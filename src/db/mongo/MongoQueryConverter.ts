/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

import { AppException } from "../../api/AppException";
import * as types from "../../types";
export class MongoQueryConverter {
    
    private static readonly whitelist: string[] = ["id", "userId", "creator", "createDate", "created", "userPubKey", "lastModifier", "lastModificationDate", "lastModificationDate", "users", "messages", "author", "lastEntryDate", "entries", "lastFileDate", "files", "size", "entryKey"];
    
    /**
     * @param metaPath where the queryable copy of the public metadata sits in the documents being matched, as a
     * dotted path. A container keeps it inside the client's blob (`data.publicMetaObject`, the default); a space
     * keeps it in a field of its own, and a group's is joined in from another collection.
     */
    static convertQuery(query: types.core.Query, metaPath?: string): {$match: unknown} {
        const match = {
            $match: this.convertQueryRecursievly(query, metaPath),
        };
        return match;
    }
    
    /** Whether the query reaches past the document's own `#` fields into the public metadata beside it. */
    static referencesPublicMeta(query: types.core.Query): boolean {
        if (this.isAndQuery(query)) {
            return query.$and.some(q => this.referencesPublicMeta(q));
        }
        if (this.isOrQuery(query)) {
            return query.$or.some(q => this.referencesPublicMeta(q));
        }
        if (this.isNorQuery(query)) {
            return query.$nor.some(q => this.referencesPublicMeta(q));
        }
        return Object.keys(query).some(key => !key.startsWith("#"));
    }
    
    private static convertQueryRecursievly(query: types.core.Query, metaPath?: string): any {
        if (this.isAndQuery(query)) {
            return {$and: query.$and.map(q => this.convertQueryRecursievly(q, metaPath))};
        }
        if (this.isOrQuery(query)) {
            return {$or: query.$or.map(q => this.convertQueryRecursievly(q, metaPath))};
        }
        if (this.isNorQuery(query)) {
            return {$nor: query.$nor.map(q => this.convertQueryRecursievly(q, metaPath))};
        }
        const matchConditions = Object.entries(query).map(([key, value]) => this.condition(key, value, metaPath));
        return {
            $and: matchConditions,
        };
    }
    
    /**
     * One field of a query, as the stage matches it.
     *
     * A `null` asked of a public-metadata field is asked of a field that is there and holds null. Mongo matches a
     * missing path against `null` as well, so without `$exists` a query for `{name: null}` would serve every
     * document whose public metadata is not a JSON object at all — the ones a `#`-less query is meant to pass over.
     * A `#` field is the document's own and keeps the plain comparison, and so does a query that names `$exists`
     * itself: that one has already said which of the two it means.
     */
    private static condition(key: string, value: types.core.PropertyQuery, metaPath?: string) {
        const name = this.convertName(key, metaPath);
        const parsed = this.parseValue(value);
        if (key.startsWith("#")) {
            return {[name]: parsed};
        }
        if (parsed === null) {
            return {[name]: {$eq: null, $exists: true}};
        }
        if (typeof parsed === "object" && parsed.$eq === null && !("$exists" in parsed)) {
            return {[name]: {...parsed, $exists: true}};
        }
        return {[name]: parsed};
    }
    
    private static parseValue(value: types.core.PropertyQuery) {
        if (typeof value !== "object" || value === null) {
            return value;
        }
        const matchCodition: types.core.PropertyQuery&{$regex?: RegExp} = value;
        if (matchCodition.$contains || matchCodition.$endsWith || matchCodition.$startsWith) {
            matchCodition.$regex = this.assemblyRegex(matchCodition.$startsWith, matchCodition.$contains, matchCodition.$endsWith);
            delete matchCodition.$startsWith;
            delete matchCodition.$contains;
            delete matchCodition.$endsWith;
        }
        return matchCodition;
    }
    
    private static assemblyRegex(startsWith: string|undefined, contains: string|undefined, endsWith: string|undefined): RegExp {
        const startPart = startsWith ? `^${this.escapeRegexValue(startsWith)}` : "";
        const containsPart = contains ? `${this.escapeRegexValue(contains)}` : "";
        const endPart = endsWith ? `${this.escapeRegexValue(endsWith)}$` : "";
        
        const pattern = `${startPart}.*${containsPart}.*${endPart}`;
        
        return new RegExp(pattern);
    }
    
    private static isAndQuery(query: types.core.Query): query is {$and: types.core.Query[]} {
        return "$and" in query;
    }
    
    private static isOrQuery(query: types.core.Query): query is {$or: types.core.Query[]} {
        return "$or" in query;
    }
    
    private static isNorQuery(query: types.core.Query): query is {$nor: types.core.Query[]} {
        return "$nor" in query;
    }
    
    private static convertName(originalString: string, metaPath?: string) {
        if (originalString.startsWith("#")) {
            const field = originalString.substring(1);
            if (!this.whitelist.includes(field)) {
                throw new AppException("INVALID_PARAMS", "Query trying to access restricted or wrong field");
            }
            return field === "id" ? "_id" : field;
        }
        return `${metaPath || "data.publicMetaObject"}.${originalString}`;
    }
    
    private static escapeRegexValue(str: string) {
        const toEscape = ".^$*+?()[]{}\\/|-]";
        let result = "";
        for (const c of str) {
            result += toEscape.includes(c) ? "\\" + c : c;
        }
        return result;
    }
}
