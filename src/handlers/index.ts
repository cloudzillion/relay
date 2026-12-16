// src/handlers/index.ts
import { handleMediaJob } from './media.js';
import { handlePrintJob } from './print.js';
import { handleLanProbeJob } from './probe.js';
import type { CapabilityHandler, JobEventType } from './types.js';

export const CAPABILITY_HANDLERS: Record<JobEventType, CapabilityHandler> = {
    PRINT_JOB: handlePrintJob,
    TEST_PRINT: handlePrintJob,
    RECEIPT_JOB: handlePrintJob,
    TAG_JOB: handlePrintJob,
    TAG_ZPL: handlePrintJob,
    CAMERA_SNAPSHOT: handleMediaJob,
    CAMERA_CLIP: handleMediaJob,
    LOCAL_FETCH: handleMediaJob,
    LAN_PROBE: handleLanProbeJob,
};

export const JOB_EVENT_NAMES = Object.keys(CAPABILITY_HANDLERS) as JobEventType[];

export function isJobEventType(name: string): name is JobEventType {
    return Object.prototype.hasOwnProperty.call(CAPABILITY_HANDLERS, name);
}
