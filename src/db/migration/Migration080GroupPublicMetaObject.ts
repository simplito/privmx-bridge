/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

import * as mongodb from "mongodb";
import { IOC } from "../../service/ioc/IOC";
import { MigrationId } from "./MigrationManager";
import { GroupStateRepository } from "../../service/cloud/GroupStateRepository";
import { FilterableMeta } from "../../service/cloud/FilterableMeta";
import * as db from "../Model";

/**
 * Gives every public-metadata entry the queryable copy `groupList` filters on, read from the bytes the entry
 * already holds.
 *
 * Groups shipped before the plane was filterable, so their entries carry the client's blob and nothing else: a
 * query over a field of the public metadata would pass over every group written before this, which is every
 * group there is. An entry whose bytes are not a JSON object is backfilled with `null`, the same as a write
 * would give it — the field is then there, saying there is nothing to match, instead of being absent and
 * leaving the two cases to be told apart by readers.
 */
export class Migration080GroupPublicMetaObject {
    
    static id = <MigrationId>"Migration_080_GroupPublicMetaObject";
    /** One transaction over every group's entry could outlive Mongo's 60 s limit; each write is idempotent. */
    static transaction = false;
    
    static async go(ioc: IOC, session: mongodb.ClientSession|undefined): Promise<void> {
        const entries = await ioc.getMongoDbManager().createOrGetCollection<Omit<db.group.GroupPublicMetaEntry, "id">>(
            GroupStateRepository.PUBLIC_META_ENTRY_COLLECTION_NAME,
        );
        const stored = entries.find({}, {session, projection: {data: 1}});
        for await (const entry of stored) {
            await entries.updateOne(
                {_id: (entry as {_id: unknown})._id} as mongodb.Filter<Omit<db.group.GroupPublicMetaEntry, "id">>,
                {$set: {publicMetaObject: FilterableMeta.copyOfBlob(entry.data)}},
                {session},
            );
        }
    }
}
