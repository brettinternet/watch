/**
 * Composition root for `task doctor`.
 * Imports both collector and host-tools registries so `loadConfig()` validates every
 * `collectors.*` and `host_tools.*` block against its module-owned schema while preserving
 * the one-way import boundaries (`triage -> collectors -> core <- host-tools`).
 */
import "./collectors/registry";
import "./host-tools/registry";
import { runDoctor } from "./triage/doctor";

if (import.meta.main) await runDoctor();
