"use strict";
// Copies the installers of this repository into the package, so there is only one version of them.
const fs = require("node:fs");
const path = require("node:path");

const npmDir = path.join(__dirname, "..");
const repoDir = path.join(npmDir, "..");

fs.mkdirSync(path.join(npmDir, "install"), { recursive: true });
for (const file of ["install/install.sh", "install/install.ps1", "LICENSE"]) {
  fs.copyFileSync(path.join(repoDir, file), path.join(npmDir, file));
}
