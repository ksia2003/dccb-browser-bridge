/**
 * Tool: enter — a channel of the server asks to use this Chrome, before its work (6.3.0, lib/door.ts).
 *
 * args:
 *   workspace  the work space it is about to use (default "default")
 *   channel    the channel's id; `name` its name, as the person sees it on Discord
 *   url        the first page it wants, if known
 *
 * Returns { entered: true | false }. Where the person has to be asked it returns when they answered, however long that takes.
 */
import { register } from "../registry";
import { enter } from "../door";

register("enter", enter);
