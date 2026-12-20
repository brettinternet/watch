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

export {
  type CollectorContext,
  type CollectorDoctorContext,
  type CollectorModule,
  CollectorRegistry,
  collectorRegistry,
  type CollectorResult,
  type CollectorRuntimeHooks,
  type DoctorCheck,
  type NormalizedSignal,
  normalizedToSignal,
  scopedCollectorEnv,
  signalToNormalized,
  type UrgencyHint,
} from "./contract";
