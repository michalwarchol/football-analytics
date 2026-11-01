import { backfillCommand } from "./historical-commands.js";

const code = await backfillCommand(process.argv.slice(2));
process.exitCode = code;
