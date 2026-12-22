// Saved arrangements, kept on the boat's server: the same store as before
// (`createLayouts`), in the PC's own look.

import { createSignal, For, Show, type JSX } from "solid-js";
import Copy from "lucide-solid/icons/copy";
import Pencil from "lucide-solid/icons/pencil";
import Trash2 from "lucide-solid/icons/trash-2";
import { applyArrangement, arrangementFromChrome } from "../../chrome/config";
import { createLayouts, layoutNameError, type Layout } from "../../profiles";
import type { ShellCtx } from "../ctx";

export function copyName(of: string, taken: readonly string[]): string {
  for (let n = 1; ; n++) {
    const name = n === 1 ? `${of} copy` : `${of} copy ${n}`;
    if (!taken.includes(name)) return name;
  }
}

export function Layouts(p: { ctx: ShellCtx; onUsed: () => void }): JSX.Element {
  const store = createLayouts();
  const [name, setName] = createSignal("");
  /** What is waiting for a second press: `over`, `del:<name>`, `name:<name>`. */
  const [armed, setArmed] = createSignal("");
  const [newName, setNewName] = createSignal("");
  const trimmed = (): string => name().trim();
  const names = (): string[] => store.layouts().map((l) => l.name);
  const exists = (): boolean => names().includes(trimmed());
  const wrong = (): string | null => (trimmed() ? layoutNameError(trimmed()) : null);

  const save = async (): Promise<void> => {
    if (!trimmed() || wrong() || store.busy()) return;
    if (exists() && armed() !== "over") return void setArmed("over");
    await store.save(trimmed(), arrangementFromChrome(p.ctx.chrome()));
    setArmed("");
  };
  const use = (l: Layout): void => {
    p.ctx.setChrome((c) => applyArrangement(c, l.arrangement, p.ctx.reg));
    setName(l.name);
    p.onUsed();
  };
  const rename = async (l: Layout): Promise<void> => {
    await store.rename(l, newName());
    setArmed("");
  };

  return (
    <div class="pc-lay">
      <Show when={store.offline()}>
        <p class="pc-note">Layouts are kept on the boat's server, which does not answer.</p>
      </Show>
      <Show when={!store.offline() && !store.loading() && !store.layouts().length}>
        <p class="pc-note">No layouts saved yet.</p>
      </Show>
      <For each={store.layouts()}>
        {(l) => (
          <Show
            when={armed() === `name:${l.name}`}
            fallback={
              <Show
                when={armed() === `del:${l.name}`}
                fallback={
                  <div class="pc-row">
                    <button type="button" class="pc-line pc-grow" title="Use this layout" onClick={() => use(l)}>
                      <span class="pc-grow">{l.name}</span>
                    </button>
                    <button
                      type="button"
                      class="pc-i"
                      title="Rename"
                      aria-label={`Rename ${l.name}`}
                      onClick={() => {
                        setNewName(l.name);
                        setArmed(`name:${l.name}`);
                      }}
                    >
                      <Pencil size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      class="pc-i"
                      title="Make a copy"
                      aria-label={`Copy ${l.name}`}
                      onClick={() => void store.duplicate(l, copyName(l.name, names()))}
                    >
                      <Copy size={14} aria-hidden="true" />
                    </button>
                    <button type="button" class="pc-i" title="Delete" aria-label={`Delete ${l.name}`} onClick={() => setArmed(`del:${l.name}`)}>
                      <Trash2 size={14} aria-hidden="true" />
                    </button>
                  </div>
                }
              >
                <div class="pc-row">
                  <span class="pc-grow pc-q">Delete “{l.name}”?</span>
                  <button type="button" class="pc-b" onClick={() => setArmed("")}>
                    Keep
                  </button>
                  <button type="button" class="pc-b pc-red" onClick={() => void store.remove(l).then(() => setArmed(""))}>
                    Delete
                  </button>
                </div>
              </Show>
            }
          >
            <form
              class="pc-row"
              onSubmit={(e) => {
                e.preventDefault();
                void rename(l);
              }}
            >
              <input
                ref={(el) => queueMicrotask(() => (el.focus(), el.select()))}
                class="pc-grow"
                aria-label="New name"
                value={newName()}
                onInput={(e) => setNewName(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Escape") return;
                  e.preventDefault(); // this field only, not the whole popup
                  e.stopPropagation();
                  setArmed("");
                }}
              />
              <button type="submit" class="pc-b">
                Rename
              </button>
            </form>
          </Show>
        )}
      </For>
      <hr />
      <form
        class="pc-row"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <input
          class="pc-grow"
          placeholder="Save this one as…"
          aria-label="Layout name"
          value={name()}
          onInput={(e) => {
            setName(e.currentTarget.value);
            setArmed("");
          }}
        />
        <button type="submit" class="pc-b" classList={{ "pc-main": armed() === "over" }} disabled={!trimmed() || !!wrong() || store.busy()}>
          {armed() === "over" ? "Replace it?" : exists() ? "Replace" : "Save"}
        </button>
      </form>
      <Show when={wrong() || store.error() || store.status()}>
        {(text) => (
          <p class="pc-note" role="status">
            {text()}
          </p>
        )}
      </Show>
    </div>
  );
}
