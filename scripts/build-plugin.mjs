#!/usr/bin/env node

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import ts from "typescript";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = resolve(__dirname, "..");
const srcDir = join(projectRoot, "src");
const distDir = join(projectRoot, "dist");

mkdirSync(distDir, { recursive: true });

for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;

  const srcPath = join(srcDir, entry.name);
  const distPath = join(distDir, entry.name.replace(/\.ts$/, ".js"));
  const source = readFileSync(srcPath, "utf8");
  const transformed = ts.transpileModule(source, {
    fileName: srcPath,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      verbatimModuleSyntax: true,
      newLine: ts.NewLineKind.LineFeed,
    },
  }).outputText;

  writeFileSync(distPath, transformed, "utf8");
  process.stdout.write(`built ${distPath}\n`);
}
