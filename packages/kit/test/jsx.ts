// The tests in this package call plain functions that live in component files. Bun turns the JSX in those files
// into calls to `jsxDEV`, which Solid does not have: Solid's JSX is compiled by Vite when the app is built. This
// stands in for it so the files load. No test draws a component; one that tried would get this error.
import { plugin } from "bun"

const jsxDEV = () => {
  throw new Error("Components cannot be drawn in these tests: only the plain functions beside them are tested.")
}

plugin({
  name: "solid-jsx-stand-in",
  setup(build) {
    build.module("solid-js/jsx-dev-runtime", () => ({ exports: { jsxDEV, Fragment: jsxDEV }, loader: "object" }))
    build.module("solid-js/jsx-runtime", () => ({
      exports: { jsx: jsxDEV, jsxs: jsxDEV, Fragment: jsxDEV },
      loader: "object",
    }))
  },
})
