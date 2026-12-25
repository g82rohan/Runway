// Preact + htm in one small ES module, served from this site (public/vendor). No build step: every
// file imports from here.
export {
  h,
  html,
  render,
  Component,
  createContext,
  useState,
  useReducer,
  useEffect,
  useLayoutEffect,
  useRef,
  useMemo,
  useCallback,
  useContext,
} from '/vendor/preact-htm-3.1.1.module.js';
