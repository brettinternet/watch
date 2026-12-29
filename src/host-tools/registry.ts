/**
 * Central host-tools schema registry.
 *
 * Every host-tool module under `src/host-tools/` self-registers its Zod config schema into
 * `src/core/config.ts` via `registerHostToolSchema` on import. Importing this module ensures all
 * built-in `host_tools.*` schemas are registered before `loadConfig()` runs.
 */
import "./followups";
import "./herdr";
import "./macos";
import "./presence";
import "./repos";
import "./streaks";
import "./tell";
