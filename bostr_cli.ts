#!/usr/bin/env bun

import * as fs from "node:fs";
import * as path from "node:path";

import { nip19 } from "nostr-tools";
import { version } from "./package.json";

const argv = process.argv.slice(2);

function showHelp() {
  console.log(
    `Bunstr ${version}\n\n` +
      "Usage: bun run bostr_cli.ts [command] (argv)\n" +
      "Available commands:\n" +
      "  start [conffile]         - Start bouncer\n" +
      "  makeconf [conffile]   - Make config file\n" +
      "  checkconf [conffile]  - Check config file\n" +
      "  hexconverter [nip19]  - Convert NIP-19 string to hex\n" +
      "  help                  - Show this help text\n\n" +
      "Software is licensed under GNU AGPL v3\n" +
      "https://github.com/NextGenOP/bunstr-bouncer",
  );
}

function readPath(p: string): string {
  if (path.isAbsolute(p)) {
    return p;
  }
  return path.resolve(p);
}

async function checkConfig(configPath: string): Promise<void> {
  if (!fs.existsSync(configPath)) {
    console.error("Config not exists.");
    process.exit(2);
  }

  try {
    // Config files are TypeScript modules and execute arbitrary code on import.
    // Only load config files you wrote or fully trust.
    const configModule = await import(configPath);
    const currentConf = Object.keys(configModule.default || configModule);

    const masterModule = await import("./src/config.ts");
    const masterConf = Object.keys(masterModule.defaultConfig || masterModule.default);

    const unknown = currentConf.filter((i) => !masterConf.includes(i));
    const missing = masterConf.filter((i) => !currentConf.includes(i));

    if (unknown.length) {
      console.log(`Unknown Fields:\n- ${unknown.join("\n- ")}`);
    }
    if (missing.length) {
      console.log(`Missing Fields (defaults will be used):\n- ${missing.join("\n- ")}`);
    }
  } catch (err) {
    console.error("Error checking config:", err);
    process.exit(1);
  }
}

async function main() {
  if (argv.length === 0 || argv[0] === "help") {
    showHelp();
    process.exit(argv[0] === "help" ? 0 : 1);
  }

  switch (argv[0]) {
    case "start": {
      // No conffile → boot with the built-in defaults (config.ts's defaultConfig).
      if (argv[1]) {
        const configPath = readPath(argv[1]);
        await checkConfig(configPath);
        process.env.BUNSTR_CONFIG_PATH = configPath;
      }
      await import("./src/bunstr.ts");
      break;
    }

    case "makeconf": {
      if (!argv[1]) {
        console.log("Usage: bun run bostr_cli.ts makeconf [conffile]");
        process.exit(1);
      }

      const targetPath = readPath(argv[1]);
      if (fs.existsSync(targetPath)) {
        console.error("The specified config already exists.");
        process.exit(2);
      }

      const masterConfigPath = path.join(__dirname, "src", "config.ts");
      if (!fs.existsSync(masterConfigPath)) {
        console.error("Default config not found.");
        process.exit(2);
      }

      fs.copyFileSync(masterConfigPath, targetPath);
      console.log(`Successfully copied config file into ${argv[1]}`);
      console.log(`Edit ${argv[1]} with your editor and start with the following command:`);
      console.log(`  $ bun run bostr_cli.ts start ${argv[1]}\n`);
      break;
    }

    case "checkconf": {
      if (!argv[1]) {
        console.log("Usage: bun run bostr_cli.ts checkconf [conffile]");
        process.exit(1);
      }

      await checkConfig(readPath(argv[1]));
      console.log("\nNo config changes needed.");
      break;
    }

    case "hexconverter":
      if (!argv[1]) {
        console.log("Usage: bun run bostr_cli.ts hexconverter [npub|nsec|....] ....");
        process.exit(1);
      }

      for (const i of argv.slice(1)) {
        try {
          const decoded = nip19.decode(i);
          console.log(decoded.data);
        } catch (err) {
          console.error(`Error decoding ${i}:`, err);
        }
      }
      break;

    default:
      console.error("Unrecognized command:", argv[0]);
      showHelp();
      process.exit(1);
  }
}

main().catch((err) => {
  console.error("Error:", err);
  process.exit(1);
});
