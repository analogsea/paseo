import { createContext } from "react";

/** Shared streaming state for Markdown sub-renderers (pending links, Mermaid diagrams). */
export const MarkdownStreamingContext = createContext(false);

/** Web links also need an inert element for secondary clicks and browser menus. */
export const MarkdownLinksDisabledContext = createContext(false);
