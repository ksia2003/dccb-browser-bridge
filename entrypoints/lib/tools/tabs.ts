/**
 * Tool: tabs — the AI tabs of a work space, without opening one (6.2.0).
 *
 * args:
 *   workspace  the work space (default "default")
 *
 * Returns { tabs: [{ id, url, title }] }. An engine that attaches to a work space with no tab opens a
 * blank one to work in, so `pc-browser tab list` asks this first and answers "no tabs" itself.
 */
import { register, type ToolArgs } from "../registry";
import { listDccbTabs } from "../target";

register("tabs", async (args: ToolArgs) => ({
  tabs: (await listDccbTabs(args.workspace)).map(tab => ({ id: tab.id, url: tab.url, title: tab.title })),
}));
