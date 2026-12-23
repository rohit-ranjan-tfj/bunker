"""Checks worker.py against the mflux that is installed, without loading a model or touching the network.

    ~/Bunker/tools/mflux/bin/python worker/check.py        one line per check
    ~/Bunker/tools/mflux/bin/python worker/check.py -v     every model, mode and argument that was compared
    ~/Bunker/tools/mflux/bin/python worker/check.py --registry   mflux's model list, for families.json

It imports mflux, compares families.json with mflux's own model list, looks up every class the worker builds and
every argument it passes (`inspect.signature`), and runs the worker's real code against stand-in models that
drive mflux's real callback registry. Exits 1 when anything differs: that is the sign that mflux changed under
the worker and worker.py needs another look.
"""

from __future__ import annotations

import inspect
import json
import os
import platform
import sys
import tempfile
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

import worker as bunker  # noqa: E402 - sets HF_HUB_OFFLINE before mflux is imported

VERBOSE = "-v" in sys.argv[1:]
results: list[tuple[bool, str, str]] = []

# Every optional field set, so that every argument a plan can produce is compared.
FULL: dict[str, dict] = {
    "text": {"negative_prompt": "blurry", "guidance": 4.0, "width": 512, "height": 512},
    "edit": {"negative_prompt": "blurry", "guidance": 4.0, "references": ["a.png", "b.png"]},
    "image": {"negative_prompt": "blurry", "guidance": 4.0, "references": ["a.png"], "strength": 0.4},
    "upscale": {"image": "a.png", "scale": 2, "softness": 0.0},
}


def record(ok: bool, name: str, detail: str = "") -> bool:
    """One line per check. What went wrong is always printed; what went right only with -v."""
    results.append((ok, name, detail))
    print(f"{'ok  ' if ok else 'FAIL'}  {name}{f': {detail}' if detail and (VERBOSE or not ok) else ''}")
    return ok


def note(text: str) -> None:
    if VERBOSE:
        print(f"        {text}")


def accepts(function: Any, names: list[str]) -> list[str]:
    """The names `function` does not take."""
    parameters = inspect.signature(function).parameters
    if any(parameter.kind is inspect.Parameter.VAR_KEYWORD for parameter in parameters.values()):
        return []
    return [name for name in names if name not in parameters]


def registry() -> list[dict]:
    from mflux.cli.defaults.defaults import MODEL_INFERENCE_STEPS
    from mflux.models.common.config.model_config import AVAILABLE_MODELS

    return [
        {
            "key": key,
            "repo": config.model_name,
            "stem": config.mflux_repo_stem,
            "aliases": list(config.aliases),
            "steps": MODEL_INFERENCE_STEPS.get(key),
            "cfg": bool(config.supports_guidance),
        }
        for key, config in AVAILABLE_MODELS.items()
    ]


def check_registry() -> None:
    installed = {entry["key"]: entry for entry in registry()}
    differing = sorted(
        key for key in {*installed, *bunker.REGISTRY} if installed.get(key) != bunker.REGISTRY.get(key)
    )
    record(not differing, f"families.json lists mflux's {len(installed)} models", ", ".join(differing))
    for key, entry in bunker.WIRED.items():
        known = installed.get(key)
        problems = [
            *([] if known else ["unknown to mflux"]),
            *(["has no default step count"] if known and entry["generate"] and not known["steps"] else []),
            *(["takes no guidance"] if known and entry["guidance"] is not None and not known["cfg"] else []),
        ]
        if problems:
            record(False, f"families.json: {key}", ", ".join(problems))


def check_constants() -> None:
    from mflux.cli.defaults import defaults
    from mflux.models.flux2.cli import flux2_generate
    from mflux.models.flux3.latent_creator import flux3_reference_images

    wired = bunker.WIRED
    expected = [
        ("FLUX 3 reference limit", flux3_reference_images.MAX_REFERENCES, wired["flux3-image-klein"]["references"]),
        ("default strength", defaults.IMAGE_STRENGTH, bunker.DEFAULT_STRENGTH),
        ("size step", defaults.DIMENSION_STEP_PIXELS, 16),
        ("FLUX 3 Base guidance", defaults.GUIDANCE_SCALE, wired["flux3-image-klein-base"]["guidance"]),
        ("Qwen Image guidance", defaults.GUIDANCE_SCALE, wired["qwen-image"]["guidance"]),
        ("Qwen Image Edit guidance", defaults.GUIDANCE_SCALE_KONTEXT, wired["qwen-image-edit"]["guidance"]),
        ("FLUX.2 Base guidance", flux2_generate.DEFAULT_GUIDANCE, wired["flux2-klein-base-4b"]["guidance"]),
        ("FLUX.2 distilled guidance", flux2_generate.DISTILLED_GUIDANCE, 1.0),
    ]
    wrong = [f"{name}: mflux {actual}, worker {ours}" for name, actual, ours in expected if actual != ours]
    record(not wrong, f"{len(expected)} defaults and limits match mflux", "; ".join(wrong))


def check_adapters() -> None:
    for family in sorted({entry["family"] for entry in bunker.WIRED.values()}):
        entries = [entry for entry in bunker.WIRED.values() if entry["family"] == family]
        problems: list[str] = []
        classes: set[str] = set()
        compared = 0
        for entry in entries:
            for mode in bunker.modes(entry):
                job = {"seed": 1, "prompt": "a", "steps": 4, **FULL[mode]}
                call = bunker.plan(entry, job)
                holder, runner = bunker.resolve_class(call.load), bunker.resolve_class(call.call)
                classes.update({holder.__name__, runner.__name__})
                missing = [
                    *[f"{holder.__name__}({name}=)" for name in accepts(holder.__init__, list(bunker.LOAD_ARGUMENTS))],
                    *[
                        f"{runner.__name__}.generate_image({name}=)"
                        for name in accepts(runner.generate_image, list(call.kwargs))
                    ],
                ]
                compared += len(bunker.LOAD_ARGUMENTS) + len(call.kwargs)
                problems.extend(f"{entry['key']} {mode}: {name}" for name in missing)
                if holder is not runner and (
                    "__init__" in vars(holder)
                    or "__init__" in vars(runner)
                    or getattr(holder, "_generate", None) is not getattr(runner, "_generate", 0)
                ):
                    problems.append(f"{holder.__name__} and {runner.__name__} no longer share one core")
                if bunker.holder(entry, mode) != call.load:
                    problems.append(f"{entry['key']} {mode}: load and job disagree on the class")
                note(f"{entry['key']} {mode}: {runner.__name__}.generate_image({', '.join(call.kwargs)})")
        record(
            not problems,
            f"{family}: {', '.join(sorted(classes))}, {len(entries)} models, {compared} arguments",
            "; ".join(problems),
        )


def check_helpers() -> None:
    import mlx.core as mx
    from mflux.callbacks.callback_registry import CallbackRegistry
    from mflux.callbacks.instances.memory_saver import MemorySaver
    from mflux.utils import exif_orientation
    from mflux.utils.exceptions import StopImageGenerationException
    from mflux.utils.generated_image import GeneratedImage
    from mflux.utils.scale_factor import ScaleFactor

    memory = ("set_cache_limit", "clear_cache", "reset_peak_memory", "get_peak_memory")
    saver = ["model", "keep_transformer", "cache_limit_bytes"]
    missing = [
        *[f"mlx.core.{name}" for name in memory if not hasattr(mx, name)],
        *[f"MemorySaver({name}=)" for name in accepts(MemorySaver.__init__, saver)],
        *[f"GeneratedImage({name}=)" for name in accepts(GeneratedImage.__init__, ["image"])],
        *[f"ScaleFactor({name}=)" for name in accepts(ScaleFactor.__init__, ["value"])],
        *([] if hasattr(exif_orientation, "oriented_size") else ["exif_orientation.oriented_size"]),
        *([] if hasattr(CallbackRegistry, "register") and hasattr(CallbackRegistry, "start") else ["CallbackRegistry"]),
        *([] if issubclass(StopImageGenerationException, Exception) else ["StopImageGenerationException"]),
    ]
    record(not missing, "memory, callback, upscale and picture helpers exist", ", ".join(missing))


class Recorder:
    def __init__(self) -> None:
        self.events: list[dict] = []

    def send(self, event: str, **fields: Any) -> None:
        self.events.append({"event": event, **fields})

    def take(self) -> list[dict]:
        events, self.events = self.events, []
        return events


def stand_in(reference: bunker.ClassRef, cancel_at: dict) -> type:
    """A model that takes what the real class takes and runs mflux's real callbacks, but computes nothing."""
    from mflux.callbacks.callback_registry import CallbackRegistry
    from mflux.models.common.config.config import Config
    from PIL import Image, PngImagePlugin

    real = bunker.resolve_class(reference)

    class StandIn:
        def __init__(self, **kwargs: Any) -> None:
            inspect.signature(real.__init__).bind(self, **kwargs)
            self.model_config = kwargs["model_config"]
            self.callbacks = CallbackRegistry()
            self.prompt_cache: dict = {}
            self.bits = 4

        def generate_image(self, **kwargs: Any) -> Any:
            bound = inspect.signature(real.generate_image).bind(self, **kwargs)
            bound.apply_defaults()
            given = bound.arguments
            config = Config(
                model_config=self.model_config,
                num_inference_steps=given.get("num_inference_steps") or 1,
                width=given.get("width") or 64,
                height=given.get("height") or 64,
                guidance=given.get("guidance"),
            )
            context = self.callbacks.start(seed=given["seed"], prompt=given.get("prompt", ""), config=config)
            context.before_loop(None)
            for step in range(config.num_inference_steps):
                if cancel_at.get("step") == step:
                    cancel_at["cancel"]()
                context.in_loop(step, None, time_steps=range(config.num_inference_steps))
            context.after_loop(None)
            picture = Image.new("RGB", (config.width, config.height), (40, 90, 160))
            # What mflux's own save would embed. The worker must leave it out of the file.
            picture.info = {"prompt": given.get("prompt", ""), "exif": b"private"}
            picture.text = PngImagePlugin.PngInfo()
            return type("Generated", (), {"image": picture})()

    StandIn.__name__ = real.__name__
    return StandIn


def check_dry_run() -> None:
    from PIL import Image

    recorder = Recorder()
    cancel_at: dict = {}
    built: list[str] = []

    def resolve(reference: bunker.ClassRef) -> type:
        return stand_in(reference, cancel_at)

    subject = bunker.Worker(recorder, resolve)
    problems: list[str] = []
    with tempfile.TemporaryDirectory(prefix="bunker-images-check-") as scratch:
        reference = os.path.join(scratch, "reference.png")
        Image.new("RGB", (1600, 1200), (200, 60, 60)).save(reference)
        pictures = 0
        for key, entry in bunker.WIRED.items():
            # Named like a saved model, so that recognising the folder is part of the run.
            folder = os.path.join(scratch, f"{bunker.REGISTRY[key]['stem'] or key}-mflux-q4")
            os.makedirs(folder, exist_ok=True)
            if bunker.detect(Path(folder)) != key:
                problems.append(f"{key}: folder read as {bunker.detect(Path(folder))}")
            subject.handle({"cmd": "load", "model_path": folder})
            subject.handle({"cmd": "load", "model_path": folder})
            loads = [(event["event"], event.get("reused")) for event in recorder.take()]
            if loads != [("loading", None), ("loaded", False), ("loaded", True)]:
                problems.append(f"{key}: two loads gave {loads}")
            for mode in bunker.modes(entry):
                out = os.path.join(scratch, f"{key}-{mode}.png")
                job = {
                    "cmd": "upscale" if mode == "upscale" else "generate",
                    "id": f"{key}-{mode}",
                    "prompt": "a lighthouse at dusk",
                    "steps": 4,
                    "seed": 7,
                    "out": out,
                    **({"width": 256, "height": 192} if mode == "text" else {}),
                    **({"references": [reference]} if mode in ("edit", "image") else {}),
                    **({"strength": 0.4} if mode == "image" else {}),
                    **({"image": reference} if mode == "upscale" else {}),
                }
                subject.handle(job)
                events = recorder.take()
                names = [event["event"] for event in events]
                steps = [event["step"] for event in events if event["event"] == "progress"]
                done = events[-1] if events and events[-1]["event"] == "done" else None
                built.extend(name for name in names if name == "loading")
                if done is None:
                    problems.append(f"{key} {mode}: {events[-1] if events else 'no events'}")
                    continue
                if mode != "upscale" and steps != [0, 1, 2, 3, 4]:
                    problems.append(f"{key} {mode}: progress {steps}")
                with Image.open(out) as saved:
                    if saved.info or saved.getexif() or saved.size != (done["width"], done["height"]):
                        problems.append(f"{key} {mode}: saved {saved.size} with {sorted(saved.info)}")
                pictures += 1
                note(f"{key} {mode}: {names.count('progress')} progress events, {done['width']}x{done['height']}")
        record(
            not problems,
            f"dry run with stand-in models: {pictures} pictures, no metadata in any",
            "; ".join(problems),
        )

        # Cancel: asked for while step 2 runs, the worker must stop before step 3 and stay usable.
        folder = os.path.join(scratch, "flux-3-image-klein-mflux-q4")
        subject.handle({"cmd": "load", "model_path": folder})
        recorder.take()
        cancel_at.update(step=2, cancel=lambda: subject.cancel("stop-me"))
        job = {"cmd": "generate", "prompt": "a", "steps": 8, "seed": 1, "width": 64, "height": 64}
        subject.handle({**job, "id": "stop-me", "out": os.path.join(scratch, "stopped.png")})
        stopped = recorder.take()
        cancel_at.clear()
        subject.handle({**job, "id": "after", "out": os.path.join(scratch, "after.png")})
        after = recorder.take()
        steps = [event["step"] for event in stopped if event["event"] == "progress"]
        record(
            stopped[-1] == {"event": "cancelled", "id": "stop-me"}
            and steps == [0, 1]
            and not os.path.exists(os.path.join(scratch, "stopped.png"))
            and after[-1]["event"] == "done",
            "cancel stops before the next step and the next job still runs",
            f"progress before the stop: {steps}",
        )

        # Refusals that must never reach mflux.
        subject.handle({"cmd": "load", "model_path": "mflux-community/flux-3-image-klein-mflux-q4"})
        refused = recorder.take()
        subject.handle({"cmd": "load", "model_path": folder})
        recorder.take()
        references = [reference] * 11
        subject.handle({**job, "id": "many", "references": references, "out": os.path.join(scratch, "many.png")})
        many = recorder.take()
        out = os.path.join(scratch, "strength.png")
        subject.handle({**job, "id": "strength", "references": [reference], "strength": 0.5, "out": out})
        strength = recorder.take()
        record(
            [event["event"] for event in refused] == ["error"]
            and [event["event"] for event in many] == ["error"]
            and [event["event"] for event in strength] == ["error"],
            "a repository name, an eleventh reference and a strength on FLUX 3 are refused",
            many[-1].get("message", ""),
        )


def main() -> int:
    import mlx.core as mx
    from mflux.utils.version_util import VersionUtil

    if "--registry" in sys.argv[1:]:
        print(json.dumps(registry(), indent=2))
        return 0
    described = bunker.describe()
    print(
        f"mflux {VersionUtil.get_mflux_version()}, mlx {getattr(mx, '__version__', 'unknown')}, "
        f"Python {platform.python_version()}, HF_HUB_OFFLINE={os.environ.get('HF_HUB_OFFLINE')}"
    )
    print(f"the worker runs {len(described['models'])} models of: {', '.join(described['families'])}")
    note(", ".join(described["models"]))
    for step in (check_registry, check_constants, check_helpers, check_adapters, check_dry_run):
        try:
            step()
        except Exception as error:  # noqa: BLE001 - a check that cannot run is a failed check
            record(False, step.__name__, f"{type(error).__name__}: {error}")
    failed = [name for ok, name, _ in results if not ok]
    print(f"{len(results) - len(failed)} checks passed, {len(failed)} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
