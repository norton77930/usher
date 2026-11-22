// Preloaded into a bin subprocess (`node --import <this file> dist/bin.js`): the model runtime
// the bin creates never becomes ready, as one stuck on slow credential checks. The bin itself is
// unchanged.
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

ModelRuntime.create = () => new Promise<never>(() => undefined);
