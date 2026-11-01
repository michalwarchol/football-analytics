import { planCommand } from "./historical-commands.js";

const code = await planCommand(process.argv.slice(2));
process.exitCode = code;
