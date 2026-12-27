import { act } from "react";
import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  EnrichedMarkdownText,
  getLoadedKaTeX,
  preloadMarkdownParser,
  registerKaTeXStyleLoader,
} from "react-native-enriched-markdown";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyRootUiFont } from "@/appearance/apply-root-font.web";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { i18n } from "@/i18n/i18next";
import { darkTheme, lightTheme } from "@/styles/theme";
import { ensureKaTeXStyles } from "./katex-styles.web";
import { MarkdownRenderer } from "./renderer";
import { createMarkdownStyles } from "./styles";
import { WEB_RENDERERS } from "./renderers.web";

let root: Root;
let container: HTMLDivElement;

const toast = { show: () => () => {}, copied: () => {}, error: () => {} };
const queryClient = new QueryClient();
const scopes = createActionScopeStore();
const actions = createActionRegistry({ scopes });
const MATH_FLAGS = { latexMath: true, admonitions: true };

function wrapProviders(node: React.ReactNode) {
  return (
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <ActionRegistryProvider actions={actions} scopes={scopes}>
          <ToastApiProvider api={toast}>{node}</ToastApiProvider>
        </ActionRegistryProvider>
      </I18nextProvider>
    </QueryClientProvider>
  );
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  await preloadMarkdownParser();
  container = document.createElement("div");
  container.id = "root";
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  document.getElementById("paseo-ui-font")?.remove();
  document.documentElement.style.removeProperty("--paseo-ui-font");
});

describe("web KaTeX math rendering", () => {
  it("does not load KaTeX when rendering prose without math", async () => {
    expect(getLoadedKaTeX()).toBeNull();
    const loadStyles = vi.fn();
    registerKaTeXStyleLoader(loadStyles);

    try {
      await act(async () => {
        root.render(
          wrapProviders(
            <MarkdownRenderer text="Costs $5 and $10, or $100/mo, with $PATH and \[1, 2\]." />,
          ),
        );
      });

      expect(loadStyles).not.toHaveBeenCalled();
      expect(getLoadedKaTeX()).toBeNull();
      expect(container.querySelector('[role="math"]')).toBeNull();
      expect(container.textContent).toContain("Costs $5 and $10, or $100/mo");
      expect(container.textContent).toContain("$PATH");
    } finally {
      registerKaTeXStyleLoader(ensureKaTeXStyles);
    }
  });

  it("falls back to raw LaTeX when stylesheet loading fails and recovers on retry", async () => {
    let shouldFail = true;
    const loadStyles = vi.fn(async () => {
      if (shouldFail) throw new Error("Simulated KaTeX CSS chunk failure");
      ensureKaTeXStyles();
    });
    registerKaTeXStyleLoader(loadStyles);

    try {
      flushSync(() => {
        root.render(wrapProviders(<MarkdownRenderer text="Inline $x^2 + 1$ and $$y^2$$" />));
      });

      await vi.waitFor(() => {
        const mathNodes = container.querySelectorAll('[role="math"]');
        expect(mathNodes.length).toBe(2);
      });

      await expect.poll(() => loadStyles).toHaveBeenCalled();
      await expect(loadStyles.mock.results[0].value).rejects.toThrow(
        "Simulated KaTeX CSS chunk failure",
      );
      expect(getLoadedKaTeX()).toBeNull();
      expect(container.querySelector('[role="math"] .katex')).toBeNull();
      expect(container.textContent).toContain("$x^2 + 1$");
      expect(container.textContent).toContain("$$y^2$$");

      shouldFail = false;
      flushSync(() => {
        root.render(wrapProviders(<MarkdownRenderer text="Recovered $x^2 + 1$ and $$y^2$$" />));
      });

      await vi.waitFor(() => {
        expect(container.querySelectorAll('[role="math"] .katex-html').length).toBe(2);
      });
      expect(getLoadedKaTeX()).not.toBeNull();
      expect(document.getElementById("paseo-katex-css")).not.toBeNull();
    } finally {
      registerKaTeXStyleLoader(() => {
        ensureKaTeXStyles();
      });
    }
  });

  it("draws a border around each boxed result in display math", async () => {
    const markdown = String.raw`$$\begin{aligned}\Delta p &= x\Delta w+\Delta b \\ &= \boxed{-2\eta e(x^2+1)}\end{aligned}$$

$$\boxed{e_{\text{new}}=e\left[1-2\eta(x^2+1)\right]}$$`;
    flushSync(() => {
      root.render(wrapProviders(<MarkdownRenderer text={markdown} />));
    });

    await vi.waitFor(() => {
      expect(container.querySelectorAll(".katex-display .fbox")).toHaveLength(2);
    });
    await document.fonts.ready;
    for (const display of container.querySelectorAll(".katex-display")) {
      const frame = display.querySelector(".fbox")!;
      const content = display.querySelector(".boxpad")!.getBoundingClientRect();
      const border = frame.getBoundingClientRect();
      expect(getComputedStyle(frame).borderLeftStyle).toBe("solid");
      expect(content.width).toBeGreaterThan(0);
      expect(border.left).toBeLessThanOrEqual(content.left);
      expect(border.right).toBeGreaterThanOrEqual(content.right);
      expect(border.top).toBeLessThan(content.top);
      expect(border.bottom).toBeGreaterThan(content.bottom);
    }
  });

  it("lazily loads KaTeX and .woff2-only CSS for math, renders all 5 syntaxes, and renders synchronously on second mount", async () => {
    applyRootUiFont("'Custom UI Font', sans-serif");

    const markdown = [
      "Inline $E = mc^2$ and \\(a^2 + b^2 = c^2\\).",
      "",
      "$$x^2 + y^2 = z^2$$",
      "",
      "\\[\\int_0^1 x^2\\,dx\\]",
      "",
      "```math",
      "\\sum_{i=1}^n i",
      "```",
    ].join("\n");

    flushSync(() => {
      root.render(wrapProviders(<MarkdownRenderer text={markdown} />));
    });

    await vi.waitFor(() => {
      expect(container.querySelectorAll('[role="math"] .katex').length).toBe(5);
    });

    expect(getLoadedKaTeX()).not.toBeNull();

    const styleEl = document.getElementById("paseo-katex-css");
    expect(styleEl).not.toBeNull();
    const css = styleEl?.textContent ?? "";
    expect(css).toContain(".woff2");
    expect(css).not.toContain('.woff")');
    expect(css).not.toContain('.ttf")');

    const mathNodes = Array.from(container.querySelectorAll<HTMLElement>('[role="math"]'));
    expect(mathNodes.map((el) => el.dataset.display)).toEqual([
      "inline",
      "inline",
      "block",
      "block",
      "block",
    ]);
    expect(mathNodes[0]?.dataset.mathSource).toBe("$E = mc^2$");
    expect(mathNodes[2]?.dataset.mathSource).toBe("$$\nx^2 + y^2 = z^2\n$$");
    expect(mathNodes[0]?.querySelector(".katex-mathml")).not.toBeNull();
    expect(mathNodes[0]?.querySelector(".katex-html")).not.toBeNull();

    // KaTeX font is preserved even when applyRootUiFont is active on #root.
    const mathInner = mathNodes[0]!.querySelector<HTMLElement>(".katex")!;
    expect(getComputedStyle(mathInner).fontFamily).toContain("KaTeX_Main");

    // Second mount renders synchronously from module cache without raw-TeX flash.
    const secondHost = document.createElement("div");
    document.body.append(secondHost);
    const secondRoot = createRoot(secondHost);
    try {
      flushSync(() => {
        secondRoot.render(
          wrapProviders(
            <EnrichedMarkdownText
              markdown="Instant $x + 1$"
              flavor="github"
              md4cFlags={MATH_FLAGS}
              webRenderers={WEB_RENDERERS}
            />,
          ),
        );
      });
      // Immediately available after synchronous flushSync without waiting for timers.
      expect(secondHost.querySelector('[role="math"] .katex')).not.toBeNull();
    } finally {
      flushSync(() => secondRoot.unmount());
      secondHost.remove();
    }
  });

  it.each([
    ["light", lightTheme],
    ["dark", darkTheme],
  ] as const)(
    "renders display and inline math cleanly in %s theme with horizontal scroll",
    async (_name, theme) => {
      const { markdownStyle } = createMarkdownStyles(theme, { blockGap: 16 });
      const wideEquation = `$$${Array.from({ length: 12 }, (_, i) => `x_{${i}}`).join(" + ")}$$`;

      flushSync(() => {
        root.render(
          wrapProviders(
            <EnrichedMarkdownText
              markdown={`Inline $x$ and:\n\n${wideEquation}`}
              markdownStyle={markdownStyle}
              flavor="github"
              md4cFlags={MATH_FLAGS}
              webRenderers={WEB_RENDERERS}
            />,
          ),
        );
      });

      await vi.waitFor(() => {
        expect(container.querySelectorAll('[role="math"] .katex').length).toBe(2);
      });

      const blockMath = container.querySelector<HTMLElement>(
        '[role="math"][data-display="block"]',
      )!;
      expect(blockMath.style.backgroundColor).toBe("transparent");
      expect(blockMath.style.overflowX).toBe("auto");
      expect(blockMath.style.textAlign).toBe("center");
    },
  );

  it("renders accurate formula output across inline/display mode and repeated renders past cache turnover", async () => {
    flushSync(() => {
      root.render(
        wrapProviders(
          <MarkdownRenderer text={"Inline $x_0$ vs display:\n\n$$x_0$$\n\nRepeated $x_0$."} />,
        ),
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelectorAll('[role="math"] .katex-html').length).toBe(3);
    });

    const htmlText = (el: HTMLElement | undefined) =>
      el?.querySelector(".katex-html")?.textContent?.replace(/\u200B/g, "");
    const annotationText = (el: HTMLElement | undefined) =>
      el?.querySelector(".katex-mathml annotation")?.textContent;

    const initialMath = Array.from(container.querySelectorAll<HTMLElement>('[role="math"]'));
    expect(initialMath.map((el) => el.dataset.display)).toEqual(["inline", "block", "inline"]);
    expect(initialMath[0]?.querySelector(".katex-display")).toBeNull();
    expect(initialMath[1]?.querySelector(".katex-display")).not.toBeNull();
    expect(htmlText(initialMath[0])).toBe("x0");
    expect(htmlText(initialMath[1])).toBe("x0");
    expect(htmlText(initialMath[2])).toBe("x0");
    expect(annotationText(initialMath[0])).toBe("x_0");
    expect(annotationText(initialMath[1])).toBe("x_0");

    // Exceed the 256-entry render cache and re-render earlier formulas to verify evicted entries stay accurate.
    const manyFormulas = Array.from({ length: 265 }, (_, i) => `$a_{${i}}$`).join(" ");
    flushSync(() => {
      root.render(
        wrapProviders(<MarkdownRenderer text={`${manyFormulas} $x_0$ $$x_0$$ $a_{0}$`} />),
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelectorAll('[role="math"] .katex-html').length).toBe(268);
    });

    const rendered = Array.from(container.querySelectorAll<HTMLElement>('[role="math"]'));
    expect(htmlText(rendered[0])).toBe("a0");
    expect(annotationText(rendered[0])).toBe("a_{0}");
    expect(htmlText(rendered[264])).toBe("a264");
    expect(annotationText(rendered[264])).toBe("a_{264}");
    expect(rendered[265]?.dataset.display).toBe("inline");
    expect(htmlText(rendered[265])).toBe("x0");
    expect(rendered[266]?.dataset.display).toBe("block");
    expect(htmlText(rendered[266])).toBe("x0");
    expect(rendered[267]?.dataset.mathSource).toBe("$a_{0}$");
    expect(htmlText(rendered[267])).toBe("a0");
    expect(annotationText(rendered[267])).toBe("a_{0}");
  });
  it("keeps a standalone equals sign inside a multiline entropy identity", async () => {
    const markdown = String.raw`\[
\underbrace{H(S)}_{\text{Sequence entropy}}
=
\underbrace{H(B)}_{\text{Board entropy}}
+
\underbrace{H(S\mid B)}_{\text{Spelling entropy}}
\]

\[
\binom{10}{5}=252
\]`;
    flushSync(() => {
      root.render(wrapProviders(<MarkdownRenderer text={markdown} />));
    });
    await vi.waitFor(() => {
      expect(
        container.querySelectorAll('[role="math"][data-display="block"] .katex-html'),
      ).toHaveLength(2);
    });
    expect(container.querySelector("h1, h2, .katex-error")).toBeNull();
    const tex = Array.from(container.querySelectorAll("annotation"), (node) => node.textContent);
    expect(tex[0]).toContain("Sequence entropy");
    expect(tex[0]).toContain("=");
    expect(tex[0]).toContain("Spelling entropy");
    expect(tex[1]).toContain("\\binom{10}{5}=252");
  });
});
