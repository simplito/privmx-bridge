/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

import * as types from "../../types";
import { AppException } from "../../api/AppException";
import type { GroupRotationRateLimiter } from "../../cluster/master/ipcServices/GroupRotationRateLimiter";

/**
 * The rate-limit units one operation holds. Each is reserved up front — atomically in the master, so racing
 * requests cannot all pass on the last one — and kept when the operation commits. `unlessCommitted` hands back
 * whatever the operation still holds when it fails.
 */
export class Reservations {
    
    private held = new Set<string>();
    
    /** @param refusal what a budget spent already is refused with */
    constructor(private limiter: GroupRotationRateLimiter, private refusal: "GROUP_ROTATION_RATE_LIMIT"|"SPACE_ROTATION_RATE_LIMIT") {
    }
    
    async unlessCommitted<T>(run: () => Promise<T>): Promise<T> {
        try {
            return await run();
        }
        catch (e) {
            await this.release(...this.held);
            throw e;
        }
    }
    
    async reserve(key: string, limit?: number, windowMs?: types.core.Timespan): Promise<void> {
        if (this.held.has(key)) {
            // A transient error re-runs the whole transaction; it is still the same request.
            return;
        }
        const {allowed, retryAt} = await this.limiter.reserve({key, ...(limit === undefined ? {} : {limit}), ...(windowMs === undefined ? {} : {windowMs})});
        if (!allowed) {
            // When the oldest unit of the window is handed back: a client waits until then instead of guessing.
            throw new AppException(this.refusal, {retryAt});
        }
        this.held.add(key);
    }
    
    async release(...keys: string[]): Promise<void> {
        for (const key of keys) {
            if (this.held.delete(key)) {
                await this.limiter.release({key});
            }
        }
    }
    
    /** Spends `key`, if held, and hands back everything else. */
    async keepOnly(key: string): Promise<void> {
        this.held.delete(key);
        await this.release(...this.held);
    }
}
