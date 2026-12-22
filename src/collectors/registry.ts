/**
 * Central collector registry.
 *
 * Every collector module under `src/collectors/sources/` self-registers into `collectorRegistry`
 * on import. Adding a new collector touches only its own module and one entry here.
 */
import { type CollectorModule, collectorRegistry } from "./contract";
import { slackCollector } from "./sources/slack";
import { githubCollector } from "./sources/github";
import { linearCollector } from "./sources/linear";
import { jiraCollector } from "./sources/jira";
import { betterstackCollector } from "./sources/betterstack";
import { rootlyCollector } from "./sources/rootly";
import { mailCollector } from "./sources/mail";
import { imessageCollector } from "./sources/imessage";
import { uspsCollector } from "./sources/usps";
import { weatherCollector } from "./sources/weather";
import { trafficCollector } from "./sources/traffic";
import { earthquakeCollector } from "./sources/earthquake";
import { airqualityCollector } from "./sources/airquality";
import { dependabotCollector } from "./sources/dependabot";
import { kevCollector } from "./sources/kev";
import { hackernewsCollector } from "./sources/hackernews";
import { feedCollector } from "./sources/feed";
import { commandCollector } from "./sources/command";

export const BUILTIN_COLLECTORS: readonly CollectorModule<any>[] = [
  slackCollector,
  githubCollector,
  linearCollector,
  jiraCollector,
  betterstackCollector,
  rootlyCollector,
  mailCollector,
  imessageCollector,
  uspsCollector,
  weatherCollector,
  trafficCollector,
  earthquakeCollector,
  airqualityCollector,
  dependabotCollector,
  kevCollector,
  hackernewsCollector,
  feedCollector,
  commandCollector,
];

// Normalize registration order so built-in collectors and config schemas have a
// deterministic canonical order regardless of which module imported a source first.
collectorRegistry.reorder(BUILTIN_COLLECTORS.map((collector) => collector.kind));

export {
  type CollectorContext,
  type CollectorDoctorContext,
  type CollectorModule,
  CollectorRegistry,
  collectorRegistry,
  type CollectorResult,
  type CollectorRuntimeHooks,
  type DoctorCheck,
  type FollowupCandidate,
  type FollowupResolvedAnchor,
  type FollowupSweep,
  isOsPermissionError,
  type NormalizedSignal,
  normalizedToSignal,
  OsPermissionError,
  scopedCollectorEnv,
  signalToNormalized,
  type UrgencyHint,
} from "./contract";
