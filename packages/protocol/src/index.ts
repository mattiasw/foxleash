import { setupCommandFor } from "./handshake.ts";

/** Bump when a message shape or method contract changes incompatibly. */
export const PROTOCOL_VERSION = 8;

/**
 * The oldest protocol version the extension still serves; never above the `PROTOCOL_VERSION`
 * of the newest release npm has served for 14 days (ADR 0072).
 */
export const OLDEST_SERVED_PROTOCOL = 6;

/** The native messaging host name, as registered with Firefox. */
export const NATIVE_HOST_NAME = "foxleash";

/** The command that installs the Foxleash program on this computer. */
export const SETUP_COMMAND = setupCommandFor(undefined);

/** How the user turns on Foxleash's access to all websites; it completes "ask the user to". */
export const ALL_WEBSITES_ACCESS_STEPS =
  'open about:addons in Firefox, click Foxleash, then the Permissions tab, and under "Optional" turn on "Access your data for all websites"';

/** The oldest Node.js major version the foxleash program runs on. */
export const MINIMUM_NODE_MAJOR = 24;

/** What the setup command needs on this computer. */
export const NODE_REQUIREMENT = `Node.js ${MINIMUM_NODE_MAJOR} or later`;

/** The add-on ID Foxleash is signed and listed under; every setup's native manifest allows it. */
export const EXTENSION_ID = "foxleash@mattiasw.com";

/**
 * The add-on ID of the build loaded next to the installed add-on; only a setup from a checkout
 * lets it reach the native host.
 */
export const DEV_EXTENSION_ID = "foxleash-dev@mattiasw.com";

export * from "./handshake.ts";
export * from "./messages.ts";
export * from "./methods.ts";
export * from "./prompt-titles.ts";
