#!/usr/bin/env node
// Copies the social preview image the site shows (turno browser's card) from docs/assets into
// public/, so the repository keeps one copy of it. Runs before dev and build.
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const APP = join(dirname(fileURLToPath(import.meta.url)), "..");
const ASSETS = join(APP, "../../docs/assets");
mkdirSync(join(APP, "public"), { recursive: true });
// The site's icon is its own (public/icon.svg): the identity orb of the redesign.
copyFileSync(join(ASSETS, "turno-browser-social-preview.png"), join(APP, "public", "social-preview.png"));
