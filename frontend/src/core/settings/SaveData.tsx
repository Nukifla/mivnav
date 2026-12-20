import { Show, type Component } from "solid-js";
import { Toggle } from "../ui/Controls";
import type { ServerConfigController } from "../serverConfig";

/** Its own feedback scope, so a refused toggle reports here. */
const SAVE_DATA_SCOPE = "save-data";

/** The boat-wide "Save data" switch (`network.save_data`), at the top of the
 * Datasets section. What it holds back is decided where each download lives;
 * see docs/architecture/data-use.md. */
const SaveData: Component<{ cfg: ServerConfigController }> = (props) => (
  <div class="space-y-1 border-b border-line-2 pb-2">
    <Toggle
      label="Save data"
      hint="For mobile internet. Shared by every screen."
      checked={props.cfg.config()?.network?.save_data ?? false}
      disabled={props.cfg.busy() || props.cfg.config() == null}
      onChange={(on) =>
        void props.cfg.patch({ network: { save_data: on } }, { scope: SAVE_DATA_SCOPE })
      }
    />
    <p class="text-xs text-fg-2">
      While on, new chart editions are found but not downloaded, datasets are not updated on a
      schedule, and live map layers (live places, online satellite, OpenSeaMap) are off. Notices to
      mariners still update every few hours.
    </p>
    <p class="text-xs text-fg-2">
      You can still download by hand: “Update now” under Charts, or a dataset’s own update button.
    </p>
    <Show when={props.cfg.scope() === SAVE_DATA_SCOPE && props.cfg.error()}>
      <p class="text-xs text-alarm">{props.cfg.error()}</p>
    </Show>
  </div>
);

export default SaveData;
