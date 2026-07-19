#!/usr/bin/env bun
"use strict";

import { version } from "./package.json";
import { nip19 } from "nostr-tools";
import * as fs from "node:fs";
import * as path from "node:path";

const argv = process.argv.slice(2);

function showHelp() {
  console.log(
    `Bunstr ${version}\n` +
    "Usage: bun run bostr_cli.ts [command] (argv)\n" +
    "Available commands:\n" +
    "  makeconf [conffile]   - Make config file\n" +
    "  checkconf [conffile]  - Check config file\n" +
    "  start [conffile]      - Run bunstr with specified config\n" +
    "  hexconverter [nip19]  - Convert NIP-19 string to hex\n" +
    "  help                  - Show this help text\n\n" +
    "Software is licensed under GNU AGPL v3\n" +
    "https://github.com/NextGenOP/bunstr-bouncer"
  );
}

function readPath(p: string): string {
  return p.startsWith("/") ? p : path.join(process.cwd(), p);
}

async function main() {
  if (argv.length === 0 || argv[0] === "help") {
    showHelp();
    process.exit(argv[0] === "help" ? 0 : 1);
  }

  switch (argv[0]) {
    case "makeconf":
      if (!argv[1]) {
        console.log("Usage: bun run bostr_cli.ts makeconf [conffile]");
        process.exit(1);
      }
      
      const targetPath = readPath(argv[1]);
      if (fs.existsSync(targetPath)) {
        console.error("The specified config already exists.");
        process.exit(8);
      }

      const examplePath = path.join(__dirname, "src", "config.ts.example");
      if (!fs.existsSync(examplePath)) {
        console.error("Example config not found.");
        process.exit(254);
      }

      fs.copyFileSync(examplePath, targetPath);
      console.log(`Successfully copied example config file into ${argv[1]}`);
      console.log(`Edit ${argv[1]} with your editor and start with the following command:`);
      console.log(`  $ bun run bostr_cli.ts start ${argv[1]}\n`);
      break;

    case "checkconf":
      if (!argv[1]) {
        console.log("Usage: bun run bostr_cli.ts checkconf [conffile]");
        process.exit(1);
      }
      
      const configPath = readPath(argv[1]);
      if (!fs.existsSync(configPath)) {
        console.error("Config not exists.");
        process.exit(254);
      }

      try {
        // Try to import the config
        const configPathResolved = path.resolve(configPath);
        // For TypeScript configs, we need to use Bun's loader
        const configModule = await import(configPathResolved);
        const currentConf = Object.keys(configModule.default || configModule);
        
        // Read example config
        const examplePath = path.join(__dirname, "src", "config.ts.example");
        const exampleContent = fs.readFileSync(examplePath, "utf-8");
        
        // Extract interface from example (simple parsing)
        const masterConf = [
          "address", "port", "https", "clusters", "idle_sessions",
          "log_about_relays", "perMessageDeflate", "noscraper",
          "reconnect_time", "upstream_ratelimit_expiration", "max_client_subs",
          "max_known_events", "wait_eose", "pause_on_limit", "max_eose_score",
          "authorized_keys", "allowed_publishers", "blocked_publishers",
          "blocked_hosts", "private_keys", "server_meta", "favicon",
          "relays", "cache_relays", "loadbalancer", "user_agent"
        ];

        const unknown = currentConf.filter(i => !masterConf.includes(i));
        const missing = masterConf.filter(i => !currentConf.includes(i));

        if (unknown.length) {
          console.log("Unknown Fields:\n- " + unknown.join("\n- "));
        }
        if (missing.length) {
          console.log("Missing Fields:\n- " + missing.join("\n- "));
          console.log("\nPlease check your config and try again.");
          process.exit(1);
        } else {
          console.log("\nNo config changes needed.");
        }
      } catch (err) {
        console.error("Error checking config:", err);
        process.exit(1);
      }
      break;

    case "start":
      if (!argv[1]) {
        console.log("Usage: bun run bostr_cli.ts start [conffile]");
        process.exit(1);
      }
      
      const startPath = readPath(argv[1]);
      if (!fs.existsSync(startPath)) {
        console.error("Config not exists.");
        process.exit(254);
      }

      // Set environment variable for config path
      process.env.BUNSTR_CONFIG_PATH = startPath;
      
      // Import and start the server
      try {
        // Copy config to src/config.ts for import
        const srcConfigPath = path.join(__dirname, "src", "config.ts");
        fs.copyFileSync(startPath, srcConfigPath);
        
        console.log(`Starting bunstr with config: ${startPath}`);
        await import("./src/bunstr.ts");
      } catch (err) {
        console.error("Error starting bunstr:", err);
        process.exit(1);
      }
      break;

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
      process.exit(100);
  }
}

main().catch(err => {
  console.error("Error:", err);
  process.exit(1);
});
