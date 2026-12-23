"""Bunker's image worker: one long-lived mflux process that keeps a model in memory between pictures.

Commands arrive as JSON lines on stdin and events leave as JSON lines on stdout. Everything else (mflux's own
prints, progress bars, tracebacks) goes to stderr, which the app keeps as the log.

Commands
  load      {model_path, variant?, kind?, low_ram?, cache_limit_gb?, max_reference_pixels?}
  generate  {id, prompt, negative_prompt?, width?, height?, steps, seed, guidance?, references?, strength?, out}
  upscale   {id, image, scale?, seed?, softness?, out}
  cancel    {id}
  unload    {}
  shutdown  {}

Events
  ready     {mflux_version, mlx_version, families, models}
  loading   {model_path, variant, family}
  loaded    {seconds, variant, family, quantize, reused}    every `load` is answered by this or by `error`
  unloaded  {}
  progress  {id, step, total}        step counts finished steps
  done      {id, path, seed, seconds, width, height, steps, peak_bytes}
  cancelled {id}
  error     {id?, message}

One job runs at a time. `cancel` is read while a job runs and stops it at the next denoising step. `shutdown`
finishes what was already sent and then leaves; a closed stdin without it means the app is gone, so the job in
progress is stopped. The worker never downloads anything: it only loads folders that exist on disk.

Written against mflux 0.25. `check.py` beside this file compares every class and argument used here with the
installed mflux, without loading a model.
"""

from __future__ import annotations

import gc
import importlib
import json
import math
import os
import queue
import shutil
import sys
import tempfile
import threading
import time
import traceback
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

# Bunker is offline. A model is always a folder on disk; with this set, a mistake fails instead of downloading.
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

TABLE = json.loads((Path(__file__).resolve().parent / "families.json").read_text(encoding="utf-8"))
WIRED: dict[str, dict] = {entry["key"]: entry for entry in TABLE["models"]}
REGISTRY: dict[str, dict] = {entry["key"]: entry for entry in TABLE["registry"]}

ClassRef = tuple[str, str]

FLUX3: ClassRef = ("mflux.models.flux3.variants", "Flux3Klein")
FLUX3_EDIT: ClassRef = ("mflux.models.flux3.variants", "Flux3KleinEdit")
FLUX2: ClassRef = ("mflux.models.flux2.variants", "Flux2Klein")
FLUX2_EDIT: ClassRef = ("mflux.models.flux2.variants", "Flux2KleinEdit")
Z_IMAGE: ClassRef = ("mflux.models.z_image", "ZImage")
QWEN: ClassRef = ("mflux.models.qwen.variants.txt2img.qwen_image", "QwenImage")
QWEN_EDIT: ClassRef = ("mflux.models.qwen.variants.edit.qwen_image_edit", "QwenImageEdit")
SEEDVR2: ClassRef = ("mflux.models.seedvr2.variants.upscale.seedvr2", "SeedVR2")

# The arguments every model class is built with. `quantize` is left out on purpose: a folder saved by mflux
# records its bit width in the weights, and mflux uses the stored value.
LOAD_ARGUMENTS = ("model_config", "model_path")

DEFAULT_SIZE = 1024
DEFAULT_STRENGTH = 0.4
DEFAULT_UPSCALE = 2
DEFAULT_UPSCALE_SEED = 42
# mflux prepares one FLUX 3 reference at up to 4 megapixels, far too much for a 16 GB Mac. References larger
# than this are scaled down before mflux sees them.
MAX_REFERENCE_PIXELS = 1024 * 1024
# What mflux-save puts after a model's name: "<name>-mflux-q4", "-mflux-bf16", "-mflux-q8-lora01".
SAVED_MARKER = "-mflux-"
PROMPT_CACHE_ENTRIES = 8


class WorkerError(Exception):
    """A problem worth telling the user about as it is, without a traceback."""


@dataclass(frozen=True)
class Plan:
    """One call into mflux: the class that holds the weights, the class whose `generate_image` runs, its arguments."""

    load: ClassRef
    call: ClassRef
    kwargs: dict[str, Any]


@dataclass(frozen=True)
class Loaded:
    path: str
    variant: str
    holder: ClassRef
    low_ram: bool


# --- What to call for each family -----------------------------------------------------------------------------


def mode_of(job: dict) -> str:
    """text: from the prompt alone. image: one source picture and a strength. edit: reference pictures."""
    if "image" in job:
        return "upscale"
    if job.get("strength") is not None:
        return "image"
    if job.get("references"):
        return "edit"
    return "text"


def _common(job: dict) -> dict[str, Any]:
    return {
        "seed": job["seed"],
        "prompt": job["prompt"],
        "num_inference_steps": job["steps"],
        "height": job.get("height"),
        "width": job.get("width"),
    }


def _source(job: dict) -> dict[str, Any]:
    return {"image_path": job["references"][0], "image_strength": job["strength"]}


def _guidance(entry: dict, job: dict) -> float | None:
    if entry["guidance"] is None:
        return None
    value = job.get("guidance")
    return float(entry["guidance"] if value is None else value)


def _flux3(entry: dict, job: dict) -> Plan:
    # Only the Base checkpoint has a guidance branch; mflux takes None for the distilled one.
    kwargs = {**_common(job), "guidance": _guidance(entry, job)}
    if mode_of(job) == "edit":
        return Plan(FLUX3_EDIT, FLUX3_EDIT, {**kwargs, "image_paths": list(job["references"])})
    # Flux3KleinEdit and Flux3Klein share one loader and one `_generate` (_Flux3KleinCore), so the edit class
    # is loaded for both and a text job calls Flux3Klein.generate_image on it. Switching between making and
    # editing pictures then costs no reload.
    return Plan(FLUX3_EDIT, FLUX3, kwargs)


def _flux2(entry: dict, job: dict) -> Plan:
    # Distilled FLUX.2 accepts 1.0 only (flux2_generate._check_guidance).
    guidance = _guidance(entry, job)
    kwargs = {**_common(job), "guidance": 1.0 if guidance is None else guidance}
    mode = mode_of(job)
    if mode == "edit":
        return Plan(FLUX2_EDIT, FLUX2_EDIT, {**kwargs, "image_paths": list(job["references"])})
    if mode == "image":
        return Plan(FLUX2, FLUX2, {**kwargs, **_source(job)})
    return Plan(FLUX2, FLUX2, kwargs)


def _z_image(entry: dict, job: dict) -> Plan:
    # One class serves Z-Image and Z-Image Turbo; Turbo ignores guidance and the negative prompt.
    kwargs = {
        **_common(job),
        "guidance": _guidance(entry, job),
        "negative_prompt": (job.get("negative_prompt") or None) if entry["negative"] else None,
    }
    if mode_of(job) == "image":
        return Plan(Z_IMAGE, Z_IMAGE, {**kwargs, **_source(job)})
    return Plan(Z_IMAGE, Z_IMAGE, kwargs)


def _qwen(entry: dict, job: dict) -> Plan:
    kwargs = {
        **_common(job),
        "guidance": _guidance(entry, job),
        "negative_prompt": job.get("negative_prompt") or None,
    }
    mode = mode_of(job)
    if mode == "edit":
        references = list(job["references"])
        # The command line passes the first picture a second time, for mflux's own bookkeeping.
        return Plan(QWEN_EDIT, QWEN_EDIT, {**kwargs, "image_paths": references, "image_path": references[0]})
    if mode == "image":
        return Plan(QWEN, QWEN, {**kwargs, **_source(job)})
    return Plan(QWEN, QWEN, kwargs)


def _seedvr2(entry: dict, job: dict) -> Plan:
    from mflux.utils.scale_factor import ScaleFactor

    kwargs = {
        "seed": job["seed"],
        "image_path": job["image"],
        # A ScaleFactor multiplies the shorter side; a plain number would be that side in pixels.
        "resolution": ScaleFactor(value=job["scale"]),
        "softness": job.get("softness", 0.0),
    }
    return Plan(SEEDVR2, SEEDVR2, kwargs)


PLANNERS: dict[str, Callable[[dict, dict], Plan]] = {
    "flux3": _flux3,
    "flux2": _flux2,
    "z-image": _z_image,
    "qwen": _qwen,
    "seedvr2": _seedvr2,
}

# A stand-in job per mode, to learn which class a `load` should build before the first real job arrives.
PROBES: dict[str, dict] = {
    "text": {},
    "edit": {"references": ["reference.png"]},
    "image": {"references": ["reference.png"], "strength": DEFAULT_STRENGTH},
    "upscale": {"image": "picture.png", "scale": DEFAULT_UPSCALE},
}


def plan(entry: dict, job: dict) -> Plan:
    return PLANNERS[entry["family"]](entry, job)


def modes(entry: dict) -> list[str]:
    """What a model can be asked for, most usual first."""
    return [
        *(["text"] if entry["generate"] else []),
        *(["edit"] if entry["references"] else []),
        *(["image"] if entry["strength"] else []),
        *(["upscale"] if entry["upscale"] else []),
    ]


def holder(entry: dict, mode: str) -> ClassRef:
    return plan(entry, {"seed": 0, "prompt": "", "steps": 1, **PROBES[mode]}).load


def check(entry: dict, job: dict) -> None:
    mode = mode_of(job)
    label = entry["label"]
    if mode not in modes(entry):
        raise WorkerError(
            {
                "text": f"{label} cannot make a picture from text alone.",
                "edit": f"{label} cannot edit with reference pictures.",
                "image": f"{label} has no strength setting.",
                "upscale": f"{label} is not an upscaler.",
            }[mode]
        )
    count = len(job.get("references") or [])
    if mode == "edit" and count > entry["references"]:
        raise WorkerError(f"{label} takes at most {entry['references']} reference pictures, got {count}.")
    if mode == "image" and count != 1:
        raise WorkerError("A strength applies to exactly one source picture.")


# --- Recognising a model folder -------------------------------------------------------------------------------


def detect(folder: Path) -> str | None:
    """The mflux registry key of a saved model folder, or None.

    mflux itself reads no description from the folder: the caller names the model (`--base-model`), or the
    folder's name does. So: what `mflux-save` recorded, then the name. The app also reads the repository's
    README and always sends `variant`; this is for a `load` typed by hand.
    """
    recorded = _recorded(folder)
    if recorded:
        return recorded
    return detect_name(folder.name)


def detect_name(name: str) -> str | None:
    lowered = name.lower()
    stem = lowered[: lowered.rindex(SAVED_MARKER)] if SAVED_MARKER in lowered else lowered
    by_stem = next((key for key, entry in REGISTRY.items() if entry["stem"] and entry["stem"].lower() == stem), None)
    if by_stem:
        return by_stem
    # mflux's own rule for a directory name (ConfigResolution._infer_from_name): the longest alias in it wins.
    matches = [
        (len(alias), -index, key)
        for index, (key, entry) in enumerate(REGISTRY.items())
        for alias in entry["aliases"]
        if alias and alias.lower() in lowered
    ]
    return max(matches)[2] if matches else None


def _recorded(folder: Path) -> str | None:
    # mflux_model.json: `base_model` for a custom checkpoint, `model_name` for a built-in one.
    try:
        info = json.loads((folder / "mflux_model.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(info, dict):
        return None
    return next((info[name] for name in ("base_model", "model_name") if info.get(name) in REGISTRY), None)


# --- Pictures in and out --------------------------------------------------------------------------------------


def fit_references(paths: list[str], max_pixels: int) -> tuple[list[str], str | None]:
    """Scales oversized reference pictures down into a temporary folder. Returns the paths to use and the folder."""
    from PIL import Image, ImageOps

    fitted: list[str] = []
    workspace: str | None = None
    for index, path in enumerate(paths):
        with Image.open(path) as source:
            width, height = source.size
            if width * height <= max_pixels:
                fitted.append(path)
                continue
            scale = math.sqrt(max_pixels / (width * height))
            picture = ImageOps.exif_transpose(source).convert("RGB")
            size = (max(16, round(picture.width * scale)), max(16, round(picture.height * scale)))
            workspace = workspace or tempfile.mkdtemp(prefix="bunker-image-")
            target = os.path.join(workspace, f"reference-{index}.png")
            picture.resize(size, Image.Resampling.LANCZOS).save(target, format="PNG")
            fitted.append(target)
    return fitted, workspace


def default_size(entry: dict, references: list[str]) -> tuple[int | None, int | None]:
    """The size of a picture when the job names none."""
    if not references:
        return DEFAULT_SIZE, DEFAULT_SIZE
    # FLUX 3 sizes an edit from its first reference by itself, and does it better than a plain copy would.
    if entry["family"] == "flux3":
        return None, None
    # The others take the size of the first picture as displayed, rounded down to mflux's 16-pixel grid.
    from mflux.utils.exif_orientation import oriented_size

    width, height = oriented_size(references[0])
    return max(16, width - width % 16), max(16, height - height % 16)


def save_png(image: Any, out: str) -> None:
    """Writes pixels and nothing else: no prompt, no model path, no EXIF. mflux's own save embeds all three."""
    picture = image if image.mode in ("RGB", "RGBA") else image.convert("RGB")
    picture.info = {}
    partial = f"{out}.part"
    picture.save(partial, format="PNG")
    os.replace(partial, out)


# --- The worker -----------------------------------------------------------------------------------------------


class Channel:
    """The event stream. Takes over the real stdout so that nothing mflux prints can end up in it."""

    def __init__(self) -> None:
        self._out = os.fdopen(os.dup(1), "w", encoding="utf-8")
        os.dup2(2, 1)
        sys.stdout = sys.stderr
        self._lock = threading.Lock()

    def send(self, event: str, **fields: Any) -> None:
        line = json.dumps({"event": event, **fields}, ensure_ascii=False)
        with self._lock:
            self._out.write(line + "\n")
            self._out.flush()


def resolve_class(reference: ClassRef) -> Any:
    return getattr(importlib.import_module(reference[0]), reference[1])


class Progress:
    """mflux calls these around its denoising loop. Registered once per loaded model: there is no unregister."""

    def __init__(self, worker: "Worker") -> None:
        self.worker = worker

    def call_before_loop(
        self, seed, prompt, latents, config, canny_image=None, depth_image=None, control_images=None
    ) -> None:
        self.worker.checkpoint()

    def call_in_loop(self, t, seed, prompt, latents, config, time_steps) -> None:
        # mflux calls this once step t is set up and before it is computed, so t steps are finished. Raising
        # here leaves the loop before step t costs anything.
        self.worker.checkpoint()
        self.worker.report(t, config.num_inference_steps)

    def call_after_loop(self, seed, prompt, latents, config) -> None:
        self.worker.report(config.num_inference_steps, config.num_inference_steps)


class Worker:
    def __init__(self, channel: Any, resolve: Callable[[ClassRef], Any] = resolve_class) -> None:
        self.channel = channel
        self.resolve = resolve
        self.progress = Progress(self)
        self.model: Any = None
        self.loaded: Loaded | None = None
        # What the last `load` asked for. A low-memory model is dropped after each picture and built again
        # from this for the next one.
        self.target: dict | None = None
        self.job: str | None = None
        self.cancelled: set[str] = set()
        self.lock = threading.Lock()
        self.closing = False
        self.orphaned = False

    # Called from the reader thread.
    def cancel(self, job: Any) -> None:
        if isinstance(job, str):
            with self.lock:
                self.cancelled.add(job)

    def stopping(self) -> bool:
        with self.lock:
            return self.orphaned or (self.job is not None and self.job in self.cancelled)

    def checkpoint(self) -> None:
        if self.stopping():
            from mflux.utils.exceptions import StopImageGenerationException

            raise StopImageGenerationException("Stopped on request.")

    def report(self, step: int, total: int) -> None:
        if self.job is not None:
            self.channel.send("progress", id=self.job, step=int(step), total=int(total))

    def handle(self, command: dict) -> None:
        name = command.get("cmd")
        job = command.get("id") if isinstance(command.get("id"), str) else None
        try:
            if name == "load":
                self.load(command)
            elif name in ("generate", "upscale"):
                self.run(command, job)
            elif name == "unload":
                self.target = None
                self.unload()
                self.channel.send("unloaded")
            else:
                raise WorkerError(f"Unknown command: {name!r}")
        except WorkerError as error:
            self._failed(job, str(error))
        except Exception as error:  # noqa: BLE001 - whatever mflux raises is reported, and the worker stays up
            traceback.print_exc()
            self._failed(job, f"{type(error).__name__}: {error}")

    def _failed(self, job: str | None, message: str) -> None:
        self.channel.send("error", **({"id": job} if job else {}), message=message)

    def load(self, command: dict) -> None:
        folder = _folder(command.get("model_path"))
        variant = command.get("variant") or detect(folder)
        if variant not in WIRED:
            known = f"mflux knows it as {variant}, which" if variant in REGISTRY else "It"
            raise WorkerError(f"Cannot tell how to run {folder.name}. {known} has no adapter in this worker.")
        entry = WIRED[variant]
        kind = command.get("kind") or modes(entry)[0]
        if kind not in modes(entry):
            raise WorkerError(f"{entry['label']} cannot be loaded for {kind!r}.")
        self.target = {
            "path": str(folder),
            "entry": entry,
            "low_ram": bool(command.get("low_ram")),
            "cache_limit_gb": _number(command, "cache_limit_gb"),
            "max_reference_pixels": int(_number(command, "max_reference_pixels") or MAX_REFERENCE_PIXELS),
        }
        if not self.ensure(holder(entry, kind)):
            # Already in memory. The caller still gets its answer.
            self.channel.send(
                "loaded",
                seconds=0,
                variant=variant,
                family=entry["family"],
                quantize=getattr(self.model, "bits", None),
                reused=True,
            )

    def ensure(self, wanted: ClassRef) -> bool:
        """Makes the target model, held by class `wanted`, the one in memory. True when that took a load."""
        target = self.target
        if target is None:
            raise WorkerError("No model has been loaded.")
        entry = target["entry"]
        loaded = Loaded(target["path"], entry["key"], wanted, target["low_ram"])
        if self.model is not None and self.loaded == loaded:
            return False
        # Never two sets of weights at once.
        self.unload()
        self.channel.send("loading", model_path=target["path"], variant=entry["key"], family=entry["family"])
        started = time.monotonic()
        import mlx.core as mx
        from mflux.models.common.config.model_config import AVAILABLE_MODELS

        limit = target["cache_limit_gb"]
        if limit:
            mx.set_cache_limit(int(limit * 1000**3))
        model = self.resolve(wanted)(model_config=AVAILABLE_MODELS[entry["key"]], model_path=target["path"])
        model.callbacks.register(self.progress)
        if target["low_ram"]:
            # What `--low-ram` does: the text encoder goes once the prompt is encoded and the transformer once
            # the steps are done, so the model is spent after one picture.
            from mflux.callbacks.instances.memory_saver import MemorySaver

            saver = MemorySaver(
                model=model, keep_transformer=False, cache_limit_bytes=int((limit or 1) * 1000**3)
            )
            model.callbacks.register(saver)
        self.model, self.loaded = model, loaded
        self.channel.send(
            "loaded",
            seconds=round(time.monotonic() - started, 2),
            variant=entry["key"],
            family=entry["family"],
            quantize=getattr(model, "bits", None),
            reused=False,
        )
        return True

    def unload(self) -> None:
        if self.model is None:
            return
        self.model, self.loaded = None, None
        _tidy()

    def run(self, command: dict, job: str | None) -> None:
        if job is None:
            raise WorkerError("A job needs an id.")
        target = self.target
        if target is None:
            raise WorkerError("No model has been loaded.")
        with self.lock:
            if job in self.cancelled:
                self.cancelled.discard(job)
                self.channel.send("cancelled", id=job)
                return
            self.job = job
        from mflux.utils.exceptions import StopImageGenerationException

        workspace: str | None = None
        try:
            entry = target["entry"]
            request = _upscale_request(command) if command["cmd"] == "upscale" else _generate_request(command)
            check(entry, request)
            out = _out(command.get("out"))
            if request.get("references"):
                request["references"], workspace = fit_references(
                    request["references"], target["max_reference_pixels"]
                )
            if "image" not in request and request["width"] is None:
                request["width"], request["height"] = default_size(entry, request["references"])
            call = plan(entry, request)
            self.ensure(call.load)
            import mlx.core as mx

            mx.reset_peak_memory()
            started = time.monotonic()
            self.checkpoint()
            generated = getattr(self.resolve(call.call), "generate_image")(self.model, **call.kwargs)
            save_png(generated.image, out)
            self.channel.send(
                "done",
                id=job,
                path=out,
                seed=request["seed"],
                seconds=round(time.monotonic() - started, 2),
                width=generated.image.width,
                height=generated.image.height,
                steps=request.get("steps"),
                peak_bytes=int(mx.get_peak_memory()),
            )
        except StopImageGenerationException:
            self.channel.send("cancelled", id=job)
        finally:
            with self.lock:
                self.job = None
                self.cancelled.discard(job)
            if workspace:
                shutil.rmtree(workspace, ignore_errors=True)
            if target["low_ram"] and self.model is not None:
                self.unload()
                self.channel.send("unloaded")
            else:
                _trim(self.model)
                _tidy()


def _tidy() -> None:
    gc.collect()
    try:
        import mlx.core as mx
    except ImportError:
        return
    mx.clear_cache()


def _trim(model: Any) -> None:
    # Some families remember the embeddings of every prompt they have seen; keep that from growing for ever.
    cache = getattr(model, "prompt_cache", None)
    if isinstance(cache, dict) and len(cache) > PROMPT_CACHE_ENTRIES:
        cache.clear()


def _folder(value: Any) -> Path:
    # An absolute folder that exists, and nothing else: mflux would take "org/name" for a repository to fetch.
    if not isinstance(value, str) or not os.path.isabs(value) or not os.path.isdir(value):
        raise WorkerError(f"The model folder does not exist: {value}")
    return Path(value)


def _out(value: Any) -> str:
    if not isinstance(value, str) or not os.path.isabs(value) or not value.lower().endswith(".png"):
        raise WorkerError(f"The output must be an absolute .png path: {value}")
    os.makedirs(os.path.dirname(value), exist_ok=True)
    return value


def _number(command: dict, name: str) -> float | None:
    value = command.get(name)
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
        raise WorkerError(f"{name} must be a number, zero or more.")
    return float(value)


def _whole(command: dict, name: str, minimum: int, required: bool = True) -> int | None:
    value = command.get(name)
    if value is None and not required:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        raise WorkerError(f"{name} must be a whole number, {minimum} or more.")
    return value


def _picture(value: Any, name: str) -> str:
    if not isinstance(value, str) or not os.path.isabs(value) or not os.path.isfile(value):
        raise WorkerError(f"The {name} does not exist: {value}")
    return value


def _generate_request(command: dict) -> dict:
    prompt = command.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        raise WorkerError("A prompt is needed.")
    references = command.get("references") or []
    if not isinstance(references, list):
        raise WorkerError("references must be a list of paths.")
    width, height = _whole(command, "width", 16, required=False), _whole(command, "height", 16, required=False)
    if (width is None) != (height is None):
        raise WorkerError("Give both width and height, or neither.")
    strength = _number(command, "strength")
    if strength is not None and not 0 < strength < 1:
        raise WorkerError("strength must be between 0 and 1.")
    negative = command.get("negative_prompt")
    return {
        "prompt": prompt,
        "negative_prompt": negative if isinstance(negative, str) else None,
        "width": width,
        "height": height,
        "steps": _whole(command, "steps", 1),
        "seed": _whole(command, "seed", 0),
        "guidance": _number(command, "guidance"),
        "references": [_picture(path, "reference picture") for path in references],
        "strength": strength,
    }


def _upscale_request(command: dict) -> dict:
    scale = _number(command, "scale")
    seed = _whole(command, "seed", 0, required=False)
    return {
        "image": _picture(command.get("image"), "picture to upscale"),
        "scale": DEFAULT_UPSCALE if not scale else int(scale) if float(scale).is_integer() else scale,
        "seed": DEFAULT_UPSCALE_SEED if seed is None else seed,
        "softness": _number(command, "softness") or 0.0,
    }


def read_commands(worker: Worker, commands: "queue.Queue[dict]") -> None:
    for line in sys.stdin:
        text = line.strip()
        if not text:
            continue
        try:
            command = json.loads(text)
        except ValueError:
            print(f"worker: not JSON, ignored: {text[:200]}", file=sys.stderr)
            continue
        if not isinstance(command, dict):
            continue
        if command.get("cmd") == "cancel":
            worker.cancel(command.get("id"))
            continue
        if command.get("cmd") == "shutdown":
            worker.closing = True
        commands.put(command)
    if not worker.closing:
        # The app went away without saying so. Stop the picture in progress.
        worker.orphaned = True
    commands.put({"cmd": "shutdown"})


def describe() -> dict:
    """What this worker can run with the mflux that is installed."""
    import mlx.core as mx
    from mflux.models.common.config.model_config import AVAILABLE_MODELS
    from mflux.utils.version_util import VersionUtil

    models = [key for key in WIRED if key in AVAILABLE_MODELS]
    return {
        "mflux_version": VersionUtil.get_mflux_version(),
        "mlx_version": getattr(mx, "__version__", "unknown"),
        "families": sorted({WIRED[key]["family"] for key in models}),
        "models": models,
    }


def main() -> int:
    channel = Channel()
    try:
        ready = describe()
    except Exception as error:  # noqa: BLE001 - without mflux there is nothing to do but say so
        traceback.print_exc()
        channel.send("error", message=f"mflux could not be started: {type(error).__name__}: {error}")
        return 1
    worker = Worker(channel)
    channel.send("ready", **ready)
    commands: "queue.Queue[dict]" = queue.Queue()
    threading.Thread(target=read_commands, args=(worker, commands), name="commands", daemon=True).start()
    while True:
        command = commands.get()
        if command.get("cmd") == "shutdown":
            break
        worker.handle(command)
    worker.unload()
    return 0


if __name__ == "__main__":
    sys.exit(main())
