/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

import { Utils } from "../../utils/Utils";

/**
 * The queryable copy of a public metadata plane: what a `spaceList` or `groupList` query is matched against.
 *
 * The bridge takes it from the bytes the client sends, never from a second copy sent beside them. A copy sent
 * beside the bytes can disagree with them, and the bridge cannot tell: a container would then be listed under a
 * name its signed bytes do not hold. Taken from the bytes, there is nothing to disagree with.
 *
 * Everything that cannot be indexed is indexed as nothing — bytes that are not base64 of JSON, JSON that is an
 * array or a scalar and has no fields to address, an object nested past `MAX_DEPTH`. The bytes are stored and
 * served back whole in every one of those cases, so what a container holds never depends on what a listing can
 * filter on, and nothing a client may send is refused for the sake of the copy.
 */
export class FilterableMeta {
    
    /**
     * How deep a plane may nest and still be indexed.
     *
     * Mongo refuses a document nested past 100 levels, and neither the driver's BSON encoder nor `JSON.parse`
     * stops one first: 48 KiB of `{"a":{"a":` reaches some 8000 levels, and the write only fails at the server,
     * as an error no `AppException` names. Capped far below 100 so the limit stays a property of this check
     * rather than of how deeply the copy happens to be stored; metadata past this depth has no field a listing
     * would filter on anyway.
     */
    static readonly MAX_DEPTH = 32;
    
    /** The copy of a plane sent as base64 bytes, which is how a space sends its public one. */
    static copyOf(publicMeta: unknown): unknown {
        if (typeof publicMeta !== "string") {
            return null;
        }
        const decoded = Utils.try(() => JSON.parse(Buffer.from(publicMeta, "base64").toString()) as unknown);
        const value = decoded.success ? decoded.result : null;
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
            return null;
        }
        return FilterableMeta.deeperThan(value, FilterableMeta.MAX_DEPTH) ? null : value;
    }
    
    /** The copy of a plane sent as a blob carrying the bytes in a `publicMeta` field, as a group's is. */
    static copyOfBlob(blob: unknown): unknown {
        if (typeof blob !== "object" || blob === null) {
            return null;
        }
        return FilterableMeta.copyOf((blob as {publicMeta?: unknown}).publicMeta);
    }
    
    /** Whether `value` nests deeper than `limit` levels. Stops at the first level past the limit, so however
     *  deep the input is, the walk is not. */
    private static deeperThan(value: unknown, limit: number): boolean {
        if (value === null || typeof value !== "object") {
            return false;
        }
        if (limit <= 0) {
            return true;
        }
        return Object.values(value).some(v => FilterableMeta.deeperThan(v, limit - 1));
    }
}
