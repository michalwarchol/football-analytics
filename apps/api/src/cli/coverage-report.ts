import { coverageCommand } from "./historical-commands.js";

const code = await coverageCommand(process.argv.slice(2));
process.exitCode = code;
