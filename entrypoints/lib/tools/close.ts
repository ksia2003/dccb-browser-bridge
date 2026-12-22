/**
 * Tool: close — the AI is done with a work space (`pc-browser close`, 6.0.0).
 *
 * args:
 *   workspace  the work space (default "default")
 *
 * Every tab the AI opened for it closes now, looked at or not (6.2.0).
 * Returns { closed: [tab ids] }, or fails with Chrome's reason when a tab stayed open.
 */
import { register, type ToolArgs } from "../registry";
import { closeWorkspaceTabs } from "../pipe";

register("close", async (args: ToolArgs) => ({ closed: await closeWorkspaceTabs(args.workspace) }));
