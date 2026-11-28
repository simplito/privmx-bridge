/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

import { IOC } from "../../service/ioc/IOC";
import { MigrationId } from "./MigrationManager";

/**
 * A group's `clientResourceId` unique per context instead of globally. Its id is derived from the context and the
 * resourceId, and a resourceId may follow from a public seed, so a global index let a user of one context take a
 * name first in another, or learn that it exists there. (A space's index is per context from the start.)
 */
export class Migration079ResourceIdPerContext {
    
    static id = <MigrationId>"Migration_079_ResourceIdPerContext";
    /** Mongo forbids dropping an index inside a transaction. Both steps are idempotent. */
    static transaction = false;
    
    static async go(ioc: IOC): Promise<void> {
        const groups = await ioc.getMongoDbManager().createOrGetCollection("group");
        if (await groups.indexExists("clientResourceId_1")) {
            await groups.dropIndex("clientResourceId_1");
        }
        await groups.createIndex({contextId: 1, clientResourceId: 1}, {unique: true, partialFilterExpression: {clientResourceId: {$exists: true}}});
    }
}
