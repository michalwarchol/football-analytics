import { discoverCommand } from "./historical-commands.js";

const code = await discoverCommand(process.argv.slice(2));
process.exitCode = code;
