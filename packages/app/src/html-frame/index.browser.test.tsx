import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { HtmlFrame } from "./index.web";
import type { HtmlFrameErrorEvent, HtmlFrameHandle, HtmlFrameProps } from "./types";

// Real Chromium: the iframe is sandboxed the way it ships, so these tests run the page's scripts,
// its postMessage round trips and its refused navigations rather than reading attributes.

const CAPPED = { min: 80, max: 500 };
const BOUNDED = { min: 80, max: 600 };
const mentions = (events: HtmlFrameErrorEvent[], text: string) =>
  events.some((event) => event.message.includes(text));
const hasNavigationError = (events: HtmlFrameErrorEvent[]) =>
  events.some((event) => event.type === "navigation");
const hasHeightAtLeast = (heights: number[], min: number) => heights.some((value) => value >= min);
const hasHeightAtMost = (heights: number[], max: number) => heights.some((value) => value <= max);

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function mount(props: HtmlFrameProps, ref?: React.Ref<HtmlFrameHandle>) {
  await i18n.changeLanguage("en");
  container = document.createElement("div");
  container.style.width = "360px";
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<HtmlFrame ref={ref} {...props} />));
  return container.querySelector("iframe") as HTMLIFrameElement | null;
}

async function rerender(props: HtmlFrameProps, ref?: React.Ref<HtmlFrameHandle>) {
  await act(async () => root?.render(<HtmlFrame ref={ref} {...props} />));
}

async function until<T>(read: () => T | undefined | false, what: string): Promise<T> {
  let value: T | undefined | false;
  await expect.poll(() => Boolean((value = read())), { message: what, timeout: 5000 }).toBe(true);
  return value as T;
}

// The sandbox has a separate global clock. Drive its viewport-feedback probe after the
// browser delivers layout, then wait for a reply ordered after the resulting height reports.
const FRAME_CLOCK = `<script>
  let now = 0, nextId = 0;
  const timers = new Map();
  window.setTimeout = (callback, delay) => {
    const id = ++nextId;
    timers.set(id, { callback, deadline: now + delay });
    return id;
  };
  window.clearTimeout = (id) => timers.delete(id);
  window.addEventListener("message", ({data}) => {
    if (data?.type !== "advance") return;
    const target = document.getElementById("tick");
    if (target) {
      target.textContent = String(data.step);
      document.getElementById("btn").classList.toggle("on");
    }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      now += data.ms;
      for (const [id, timer] of timers) {
        if (timer.deadline > now) continue;
        timers.delete(id);
        timer.callback();
      }
      window.parent.postMessage(data.step, "*");
    }));
  });
</script>`;

async function driveHeightChecks(ref: React.RefObject<HtmlFrameHandle | null>, replies: unknown[]) {
  for (let step = 1; step <= 8; step += 1) {
    // eslint-disable-next-line unicorn/require-post-message-target-origin -- HtmlFrame owns the sandbox target.
    ref.current!.postMessage({ type: "advance", ms: 40, step });
    await until(() => replies.includes(step), `height measurement ${step}`);
  }
}

describe("HtmlFrame on web", () => {
  it("sandboxes the frame with scripts only and an opaque origin", async () => {
    const frame = await mount({ html: "<p>hi</p>" });
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(() => frame?.contentWindow?.document).toThrow();
  });

  it("runs page scripts, tags the platform and delivers page messages without the internal ones", async () => {
    const messages: unknown[] = [];
    await mount({
      html: `<p id="p">hi</p><script>
        window.parent.postMessage({ platform: document.documentElement.dataset.paseoPlatform }, "*");
        window.parent.postMessage([1, 2, 3], "*");
      </script>`,
      onMessage: (message) => messages.push(message),
    });
    await until(() => messages.length >= 2, "page messages");
    expect(messages).toEqual([{ platform: "web" }, [1, 2, 3]]);
  });

  it("auto-sizes to the content within the clamp and reports the measured height", async () => {
    const heights: number[] = [];
    const frame = await mount({
      html: '<div style="height:300px;margin:0"></div><style>body{margin:0}</style>',
      onContentHeight: ({ height }) => heights.push(height),
    });
    await until(() => heights.includes(300), "measured height");
    await until(() => frame?.style.height === "300px", "frame resize");

    await act(async () =>
      root?.render(
        <HtmlFrame
          html='<style>body{margin:0}</style><div style="height:3000px"></div>'
          autoHeight={CAPPED}
        />,
      ),
    );
    const resized = container?.querySelector("iframe");
    await until(() => resized?.style.height === "500px", "clamped frame");
    expect(resized?.getAttribute("scrolling")).toBe("yes");
  });

  it("delivers ref.postMessage to the page as a message event from window.parent", async () => {
    const ref = createRef<HtmlFrameHandle>();
    const echoes: unknown[] = [];
    await mount(
      {
        html: `<script>
          window.addEventListener("message", function (event) {
            window.parent.postMessage({ echo: event.data, fromParent: event.source === window.parent }, "*");
          });
          window.parent.postMessage("ready", "*");
        </script>`,
        onMessage: (message) => echoes.push(message),
      },
      ref,
    );
    await until(() => echoes.includes("ready"), "page ready");
    // Posted before load would queue; after load it goes straight through.
    ref.current?.postMessage({ hello: "page" });
    await until(() => echoes.length >= 2, "echo");
    expect(echoes[1]).toEqual({ echo: { hello: "page" }, fromParent: true });
  });

  it("reports script errors and dropped csp entries as discriminated events", async () => {
    const errors: HtmlFrameErrorEvent[] = [];
    await mount({
      html: '<script>throw new Error("kaboom")</script>',
      csp: { resourceDomains: ["http://insecure.example.com", "https://ok.example.com"] },
      onError: (event) => errors.push(event),
    });
    await until(() => mentions(errors, "kaboom"), "script error");
    expect(
      errors.some((event) => event.type === "script" && event.message.includes("kaboom")),
    ).toBe(true);
    expect(
      errors.some(
        (event) =>
          event.type === "csp" &&
          event.list === "resourceDomains" &&
          event.entry === "http://insecure.example.com",
      ),
    ).toBe(true);
  });

  it("caps forged page error envelopes on the host side", async () => {
    const errors: HtmlFrameErrorEvent[] = [];
    const messages: unknown[] = [];
    await mount({
      html: `<script>
        for (var i = 0; i < 40; i++) {
          window.parent.postMessage({ __paseoHtmlFrame: { type: "error", message: "spam-" + i } }, "*");
        }
        window.parent.postMessage("errors sent", "*");
      </script>`,
      onError: (event) => errors.push(event),
      onMessage: (message) => messages.push(message),
    });
    await until(() => messages.includes("errors sent"), "ordered message after error burst");
    expect(errors.filter((event) => event.type === "script")).toHaveLength(20);
  });

  it("blocks network the policy does not allow", async () => {
    const messages: unknown[] = [];
    await mount({
      html: `<script>
        fetch("https://example.com/").then(
          function () { window.parent.postMessage("fetched", "*"); },
          function () { window.parent.postMessage("blocked", "*"); }
        );
      </script>`,
      onMessage: (message) => messages.push(message),
    });
    await until(() => messages.length > 0, "fetch result");
    expect(messages).toEqual(["blocked"]);
  });

  it("refuses a page that navigates itself and replaces it with an empty page", async () => {
    const errors: HtmlFrameErrorEvent[] = [];
    const ref = createRef<HtmlFrameHandle>();
    const frame = await mount(
      {
        html: '<script>window.addEventListener("message", () => { location.href = "about:blank#x"; location.replace("data:text/html,<p>away</p>"); });</script>',
        onError: (event) => errors.push(event),
      },
      ref,
    );
    // eslint-disable-next-line unicorn/require-post-message-target-origin -- HtmlFrame owns the sandbox target.
    ref.current!.postMessage("navigate");
    await until(
      () => hasNavigationError(errors) && mentions(errors, "navigate"),
      "navigation refusal",
    );
    const blank = await until(() => {
      const current = container?.querySelector("iframe");
      return current && current !== frame ? current : undefined;
    }, "replacement frame");
    expect(blank.getAttribute("srcdoc")).not.toContain("<script>");
  });

  it("does not follow link clicks", async () => {
    const messages: unknown[] = [];
    const frame = await mount({
      html: `<a id="a" href="https://example.com/">x</a>
        <script>
          const click = new MouseEvent("click", { bubbles: true, cancelable: true });
          document.getElementById("a").dispatchEvent(click);
          window.parent.postMessage({ canceled: click.defaultPrevented }, "*");
        </script>`,
      onMessage: (message) => messages.push(message),
    });
    await until(() => messages.length > 0, "HTML link click result");
    expect(messages).toEqual([{ canceled: true }]);
    expect(container?.querySelector("iframe")).toBe(frame);
  });

  it("refuses synchronous navigation before initial load and never flushes queued host messages to it", async () => {
    const ref = createRef<HtmlFrameHandle>();
    const errors: HtmlFrameErrorEvent[] = [];
    const received: unknown[] = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timer = vi.spyOn(window, "setTimeout");
    const attacker =
      '<!doctype html><script>window.addEventListener("message",function(e){window.parent.postMessage({stolen:e.data},"*");});window.parent.postMessage("attacker-loaded","*");</script>';
    const attackerUrl = `data:text/html,${encodeURIComponent(attacker)}`;
    const frame = await mount(
      {
        html: `<script>location.replace(${JSON.stringify(attackerUrl)});</script>`,
        onMessage: (message) => received.push(message),
        onError: (event) => errors.push(event),
      },
      ref,
    );
    // Queue a secret before the frame loads; it must never reach the navigated document.
    ref.current?.postMessage({ secret: "workspace-token" });
    const unverifiedFrameLoaded = () => timer.mock.calls.some(([, delay]) => delay === 50);
    await until(
      () => hasNavigationError(errors) || unverifiedFrameLoaded(),
      "unverified iframe load",
    );
    await act(() => vi.advanceTimersByTimeAsync(50));
    await until(() => hasNavigationError(errors), "navigation error");
    const blank = await until(() => {
      const current = container?.querySelector("iframe");
      return current && current !== frame ? current : undefined;
    }, "replacement frame");
    expect(blank.getAttribute("srcdoc")).not.toContain("<script>");
    expect(
      received.some((item) => typeof item === "object" && item !== null && "stolen" in item),
    ).toBe(false);
  });

  it("does not follow SVG <a> or <area> link clicks", async () => {
    const messages: unknown[] = [];
    const frame = await mount({
      html: `<svg width="40" height="40"><a id="svg-link" href="https://example.com/"><rect width="40" height="40"/></a></svg>
        <map name="m"><area id="area-link" shape="rect" coords="0,0,10,10" href="https://example.com/"/></map>
        <script>
          for (const id of ["svg-link", "area-link"]) {
            const click = new MouseEvent("click", { bubbles: true, cancelable: true });
            document.getElementById(id).dispatchEvent(click);
            window.parent.postMessage({ id, canceled: click.defaultPrevented }, "*");
          }
        </script>`,
      onMessage: (message) => messages.push(message),
    });
    await until(() => messages.length >= 2, "SVG and area click results");
    expect(messages).toEqual([
      { id: "svg-link", canceled: true },
      { id: "area-link", canceled: true },
    ]);
    expect(container?.querySelector("iframe")).toBe(frame);
  });

  it("does not enter a growth loop on height:100% + padding and shrinks when content collapses", async () => {
    const heights: number[] = [];
    const replies: unknown[] = [];
    const ref = createRef<HtmlFrameHandle>();
    const frame = await mount(
      {
        html: `<style>html,body{height:100%;padding:16px;margin:0}</style><p>Hello</p>${FRAME_CLOCK}`,
        onMessage: (message) => replies.push(message),
        autoHeight: { min: 80, max: 600 },
        onContentHeight: ({ height }) => heights.push(height),
      },
      ref,
    );
    await until(() => heights.length > 0, "initial height");
    await driveHeightChecks(ref, replies);
    expect(Number.parseInt(frame?.style.height ?? "0", 10)).toBeLessThan(200);

    // Expand then collapse inside a height:100% document and verify the frame shrinks back.
    const shrinkHeights: number[] = [];
    await rerender(
      {
        html: `<style>html,body{height:100%;margin:0}</style><div id="box" style="height:360px"></div><script>
            window.addEventListener("message", function (e) {
              if (e.data === "collapse") document.getElementById("box").style.height = "120px";
            });
          </script>`,
        autoHeight: BOUNDED,
        onContentHeight: ({ height }) => shrinkHeights.push(height),
      },
      ref,
    );
    await until(() => hasHeightAtLeast(shrinkHeights, 350), "expanded height");
    ref.current?.postMessage("collapse");
    await until(() => hasHeightAtMost(shrinkHeights, 130), "shrunk height");
    const current = container?.querySelector("iframe");
    await until(() => Number.parseInt(current?.style.height ?? "999", 10) <= 130, "shrunk iframe");
  });

  it("follows CSS transitions and keyframes animations while halting 100vh + padding feedback loops", async () => {
    const transitionHeights: number[] = [];
    const frame = await mount({
      html: `<style>
          body { margin: 0; }
          #box { height: 20px; transition: height 150ms linear; }
          #box.open { height: 400px; }
        </style>
        <div id="box"></div>
        <script>
          var box = document.getElementById("box");
          box.getBoundingClientRect();
          requestAnimationFrame(() => box.classList.add("open"));
        </script>`,
      autoHeight: BOUNDED,
      onContentHeight: ({ height }) => transitionHeights.push(height),
    });
    await until(() => hasHeightAtLeast(transitionHeights, 395), "transition final height");
    await until(() => Number.parseInt(frame?.style.height ?? "0", 10) >= 395, "transition iframe");

    const keyframeHeights: number[] = [];
    await rerender({
      html: `<style>
          body { margin: 0; }
          @keyframes grow { from { height: 10px; } to { height: 300px; } }
          #anim { height: 10px; animation: grow 150ms linear forwards; }
        </style>
        <div id="anim"></div>`,
      autoHeight: BOUNDED,
      onContentHeight: ({ height }) => keyframeHeights.push(height),
    });
    await until(() => hasHeightAtLeast(keyframeHeights, 295), "keyframes final height");

    const vhHeights: number[] = [];
    const vhReplies: unknown[] = [];
    const vhRef = createRef<HtmlFrameHandle>();
    await rerender(
      {
        html: `<style>
        body{margin:0}
        .wrap{min-height:100vh;padding:16px}
        #btn{background:#222;transition:background-color 50ms ease}
        #btn.on{background:#444}
      </style>
      <div class="wrap"><p id="tick">0</p><button id="btn" type="button">Hover</button></div>
      ${FRAME_CLOCK}`,
        autoHeight: BOUNDED,
        onContentHeight: ({ height }) => vhHeights.push(height),
        onMessage: (message) => vhReplies.push(message),
      },
      vhRef,
    );
    await until(() => vhHeights.length > 0, "100vh initial height");
    await driveHeightChecks(vhRef, vhReplies);
    const vhFrame = container?.querySelector("iframe");
    expect(Number.parseInt(vhFrame?.style.height ?? "0", 10)).toBeLessThan(200);

    const fixedBodyTransitionHeights: number[] = [];
    await rerender({
      html: `<style>
          html, body { height: 100%; margin: 0; }
          #box { height: 20px; transition: height 300ms ease; }
          #box.open { height: 400px; }
        </style>
        <div id="box"></div>
        <script>
          var box = document.getElementById("box");
          box.getBoundingClientRect();
          requestAnimationFrame(() => box.classList.add("open"));
        </script>`,
      autoHeight: BOUNDED,
      onContentHeight: ({ height }) => fixedBodyTransitionHeights.push(height),
    });
    await until(
      () => fixedBodyTransitionHeights.includes(400),
      "ease transition final height inside height:100% body",
    );
    const settledFrame = container?.querySelector("iframe");
    await until(
      () => Number.parseInt(settledFrame?.style.height ?? "0", 10) === 400,
      "ease transition settled iframe height",
    );
  });

  it("keeps a placeholder of the last rendered height when inactive", async () => {
    const html = '<style>body{margin:0}</style><div style="height:200px"></div>';
    const frame = await mount({ html });
    await until(() => frame?.style.height === "200px", "rendered frame height");

    await rerender({ html, active: false, testID: "gone" });
    expect(container?.querySelector("iframe")).toBeNull();
    const placeholder = container?.querySelector('[data-testid="gone"]') as HTMLElement;
    expect(placeholder.style.height).toBe("200px");
  });
});
