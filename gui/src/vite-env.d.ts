/// <reference types="vite/client" />

// React 19 moved the global `JSX` namespace into `React.JSX`. The codebase uses
// the bare `JSX.Element` form in several places; this shim restores the global
// alias so those types keep resolving without touching every file.
import type { JSX as ReactJSX } from "react";

declare global {
  namespace JSX {
    type Element = ReactJSX.Element;
    interface ElementChildrenAttribute {
      children: unknown;
    }
    interface IntrinsicElements extends ReactJSX.IntrinsicElements {}
    interface IntrinsicAttributes extends ReactJSX.IntrinsicAttributes {}
    interface IntrinsicClassAttributes<T>
      extends ReactJSX.IntrinsicClassAttributes<T> {}
  }
}
