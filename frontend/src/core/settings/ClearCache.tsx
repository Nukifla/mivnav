import RefreshCw from "lucide-solid/icons/refresh-cw";
import { createSignal, Show, type Component } from "solid-js";
import { hardResetClient } from "../hardReset";
import { AccordionSection } from "../ui/Accordion";
import { Button } from "../ui/Button";

/** Two presses: it wipes this device's settings with the caches, for good. */
const ClearCacheSection: Component = () => {
  const [armed, setArmed] = createSignal(false);
  return (
    <AccordionSection value="clear-cache" title="Clear cache" icon={RefreshCw}>
      <p class="text-xs text-fg-2">
        For when this screen keeps showing something old. It also clears this screen's own settings, such as the
        dashboard and shortcuts. The boat's settings, routes and charts stay.
      </p>
      <div class="flex flex-wrap items-center gap-2">
        <Show when={armed()} fallback={<Button onClick={() => setArmed(true)}>Clear cache and reload</Button>}>
          <Button variant="danger" onClick={() => void hardResetClient()}>
            Clear this screen and reload
          </Button>
          <Button onClick={() => setArmed(false)}>Cancel</Button>
        </Show>
      </div>
    </AccordionSection>
  );
};

export default ClearCacheSection;
