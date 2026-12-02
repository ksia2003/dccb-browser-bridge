/**
 * Tool: close — the AI is done with a work space (`pc-browser close`, 6.0.0), or with every idle one
 * (`pc-browser close --all`, 6.2.0).
 *
 * args:
 *   workspace  the work space (default "default")
 *   all        true: every work space no engine is using now, instead of `workspace`
 *
 * The AI's tabs of that work space close, all of them (6.2.0). Returns { closed: [tab ids] }, and
 * with `all` also { busy: [work spaces an engine is using, left open] }. An extension older than
 * 6.2.0 ignores `all` and closes "default": pc-browser asks for the version first.
 */
import { register, type ToolArgs } from "../registry";
import { closeIdleWorkspaces, closeWorkspaceTabs } from "../pipe";

register("close", async (args: ToolArgs) => args.all === true
  ? await closeIdleWorkspaces()
  : { closed: await closeWorkspaceTabs(args.workspace) });
