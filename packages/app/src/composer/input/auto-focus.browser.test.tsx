import React, { useCallback, useLayoutEffect, useState } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { ComposerKeyboardScopeProvider } from "@/composer/keyboard-scope";
import { ComposerEditingSession } from "@/composer/editing-session";
import type { TextReplacement } from "@/composer/types";
import { MessageInput, type MessageInputRef } from "./input";

vi.stubGlobal("React", React);

afterEach(cleanup);

const panes = [
  { kind: "initial", key: "Alpha", text: "Alpha" },
  { kind: "initial", key: "Bravo", text: "Bravo" },
] as const satisfies readonly TextReplacement[];
type Pane = (typeof panes)[number]["key"];

function noop() {}

it("focuses the destination editor during the pane switch commit", async () => {
  const focusAtCommit = new Map<Pane, Element | null>();

  function SwitchableComposers() {
    const [selected, setSelected] = useState<Pane>("Alpha");
    const selectPane = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
      const pane = panes.find(({ key }) => key === event.currentTarget.value);
      if (pane) setSelected(pane.key);
    }, []);
    useLayoutEffect(() => {
      focusAtCommit.set(selected, document.activeElement);
    }, [selected]);

    return (
      <>
        {panes.map((replacement) => {
          const pane = replacement.key;
          const active = selected === pane;
          return (
            <React.Fragment key={pane}>
              <button type="button" value={pane} onClick={selectPane}>
                {pane}
              </button>
              <div hidden={!active} data-testid={pane}>
                <ComposerKeyboardScopeProvider
                  isPaneFocused={active}
                  isActiveComposer={active}
                  isCommandCenterTarget={active}
                >
                  <MessageInput
                    value={pane}
                    onChangeText={noop}
                    onSubmit={noop}
                    attachments={[]}
                    cwd="/workspace"
                    attachmentMenuItems={[]}
                    client={null}
                    defaultSendBehavior="interrupt"
                    sendShortcut="enter"
                    autoFocus
                    textReplacement={replacement}
                  />
                </ComposerKeyboardScopeProvider>
              </div>
            </React.Fragment>
          );
        })}
      </>
    );
  }

  render(
    <CoreRegistriesProvider>
      <ViewportProvider>
        <ToastProvider>
          <SwitchableComposers />
        </ToastProvider>
      </ViewportProvider>
    </CoreRegistriesProvider>,
  );
  const alpha = page.getByTestId("Alpha").getByRole("textbox");
  await expect.element(alpha).toHaveFocus();
  await page.getByRole("button", { name: "Bravo", exact: true }).click();

  const bravo = page.getByTestId("Bravo").getByRole("textbox");
  expect(focusAtCommit.get("Bravo")).toBe(bravo.element());
  await userEvent.keyboard("{End}b");
  await expect.element(bravo).toHaveValue("Bravob");

  await page.getByRole("button", { name: "Alpha", exact: true }).click();
  expect(focusAtCommit.get("Alpha")).toBe(alpha.element());
  await expect.element(alpha).toHaveValue("Alpha");
});

function RestoredDraft({
  editingSession,
  inputRef,
  onFocusChange,
}: {
  editingSession?: ComposerEditingSession;
  inputRef?: React.Ref<MessageInputRef>;
  onFocusChange?: (focused: boolean) => void;
}) {
  const replacement = panes[1];
  return (
    <CoreRegistriesProvider>
      <ViewportProvider>
        <ToastProvider>
          <ComposerKeyboardScopeProvider isPaneFocused isActiveComposer isCommandCenterTarget>
            <MessageInput
              ref={inputRef}
              value={replacement.text}
              onChangeText={noop}
              onSubmit={noop}
              attachments={[]}
              cwd="/workspace"
              attachmentMenuItems={[]}
              client={null}
              defaultSendBehavior="interrupt"
              sendShortcut="enter"
              autoFocus
              editingSession={editingSession}
              onFocusChange={onFocusChange}
              textReplacement={replacement}
            />
          </ComposerKeyboardScopeProvider>
        </ToastProvider>
      </ViewportProvider>
    </CoreRegistriesProvider>
  );
}

function onEditorFocus(update: (editor: HTMLTextAreaElement) => void) {
  return (focused: boolean) => {
    const editor = document.activeElement;
    if (focused && editor instanceof HTMLTextAreaElement) update(editor);
  };
}

it("appends the first key to a freshly mounted desktop draft", async () => {
  await page.viewport(1280, 800);
  let selectionAtFocus: number[] | undefined;
  const recordInitialSelection = onEditorFocus((editor) => {
    selectionAtFocus ??= [editor.selectionStart, editor.selectionEnd];
  });
  render(<RestoredDraft onFocusChange={recordInitialSelection} />);
  const editor = page.getByRole("textbox");
  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard("b");
  await expect.element(editor).toHaveValue("Bravob");
  expect(selectionAtFocus).toEqual([5, 5]);
});

it("honors a deliberate selection set when the fresh editor receives focus", async () => {
  await page.viewport(1280, 800);
  const selectRange = onEditorFocus((editor) => editor.setSelectionRange(1, 4));
  render(<RestoredDraft onFocusChange={selectRange} />);
  const editor = page.getByRole("textbox");
  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard("b");
  await expect.element(editor).toHaveValue("Bbo");
});

it("restores a programmatic range when the editor remounts within its editing session", async () => {
  await page.viewport(1280, 800);
  const editingSession = new ComposerEditingSession();
  const inputRef = React.createRef<MessageInputRef>();
  const view = render(
    <RestoredDraft key="previous" inputRef={inputRef} editingSession={editingSession} />,
  );
  const editor = page.getByRole("textbox");
  await expect.element(editor).toHaveFocus();
  const previous = editor.element();
  act(() => inputRef.current?.setSelection({ start: 1, end: 4 }));
  view.rerender(
    <RestoredDraft key="replacement" inputRef={inputRef} editingSession={editingSession} />,
  );
  expect(editor.element()).not.toBe(previous);
  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard("b");
  await expect.element(editor).toHaveValue("Bbo");
});
