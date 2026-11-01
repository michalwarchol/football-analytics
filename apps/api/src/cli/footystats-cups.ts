import { cupCoverageCommand, discoverCupsCommand, importCupsCommand, planCupsCommand } from "./cup-commands.js";

const [action, ...argv] = process.argv.slice(2);
const commands = {
  discover: discoverCupsCommand,
  plan: planCupsCommand,
  import: importCupsCommand,
  coverage: cupCoverageCommand,
} as const;

const command = commands[action as keyof typeof commands];
if (!command) {
  console.error("Usage: footystats-cups.ts <discover|plan|import|coverage> [options]");
  process.exitCode = 2;
} else {
  const code = await command(argv);
  process.exitCode = code;
}
