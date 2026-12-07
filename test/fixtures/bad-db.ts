#!/usr/bin/env bun
// Stands in for opencode acp when its local database can't be opened: it says so on stderr and exits before initialize.
console.error("Error: Database is not empty and has no session table");
process.exit(1);
