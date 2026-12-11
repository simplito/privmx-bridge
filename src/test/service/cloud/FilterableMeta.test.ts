/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

import "q2-test";
import * as assert from "assert";
import { FilterableMeta } from "../../../service/cloud/FilterableMeta";
import { Utils } from "../../../utils/Utils";

/**
 * What a `spaceList` or `groupList` query is matched against: the bridge's own reading of the bytes a client
 * sent. A space sends them as the plane itself, a group inside the blob its plane is; neither sends a second
 * copy, so neither can be listed under a name its bytes do not hold.
 */

const b64 = (text: string) => Buffer.from(text).toString("base64");
/** `{"a":{"a":...1...}}`, `levels` deep. */
const nested = (levels: number) => "{\"a\":".repeat(levels) + "1" + "}".repeat(levels);

it("indexes a public plane that is a JSON object, and nothing else", () => {
    assert.deepStrictEqual(FilterableMeta.copyOf(b64(JSON.stringify({name: "crm"}))), {name: "crm"});
    assert.strictEqual(FilterableMeta.copyOf(b64("{not json")), null);
    assert.strictEqual(FilterableMeta.copyOf(b64(JSON.stringify([{name: "crm"}]))), null, "an array has no fields to address");
    assert.strictEqual(FilterableMeta.copyOf(b64(JSON.stringify("crm"))), null, "nor has a scalar");
    assert.strictEqual(FilterableMeta.copyOf(b64(JSON.stringify(null))), null);
    assert.strictEqual(FilterableMeta.copyOf(7), null, "nor bytes that are not a string at all");
});

/**
 * Mongo refuses a document nested past 100 levels and nothing before it does: the driver's encoder passes such a
 * document on, and `JSON.parse` reads thousands of levels out of the 48 KiB a public plane may decode to. Left
 * unchecked the write reaches the server and fails there, as an error no `AppException` names — so the depth is
 * refused the way every other unindexable plane is, by being indexed as nothing.
 */
it("refuses to index a public plane nested past the depth Mongo would reject", () => {
    const at = (levels: number) => FilterableMeta.copyOf(b64(nested(levels)));
    assert.notStrictEqual(at(FilterableMeta.MAX_DEPTH), null, "the deepest plane still indexed");
    assert.strictEqual(at(FilterableMeta.MAX_DEPTH + 1), null, "one level past it is not");
    assert.ok(FilterableMeta.MAX_DEPTH < 100, "and the cap leaves room below Mongo's own limit");
    
    // The case that reaches Mongo: deep enough to be refused there, small enough to pass every check before it.
    const far = nested(8000);
    assert.ok(far.length < 48 * 1024, "8000 levels fit in the bytes a public plane may decode to");
    assert.ok(Utils.try(() => JSON.parse(far)).success, "and `JSON.parse` reads them without complaint");
    assert.strictEqual(FilterableMeta.copyOf(b64(far)), null, "so the depth check is the only thing stopping it");
});

it("indexes metadata nested as deeply as anything real", () => {
    const deep = {a: {b: {c: {d: {name: "crm", tags: ["x"], members: [{id: "u1", seat: 0}]}}}}};
    assert.deepStrictEqual(FilterableMeta.copyOf(b64(JSON.stringify(deep))), deep);
});

/**
 * A group sends its plane as a blob — the bytes in `publicMeta`, the signed envelope around them beside it. The
 * copy is read out of that field and out of nothing else: a `publicMetaObject` an older endpoint still sends
 * along is not what the listing matches, so it cannot say anything the bytes do not.
 */
it("reads a group's plane out of the blob's bytes, never out of a copy sent beside them", () => {
    const bytes = b64(JSON.stringify({name: "Team"}));
    assert.deepStrictEqual(FilterableMeta.copyOfBlob({publicMeta: bytes}), {name: "Team"});
    assert.deepStrictEqual(FilterableMeta.copyOfBlob({publicMeta: bytes, publicMetaObject: {name: "Other"}}), {name: "Team"},
        "the bytes win over a copy that disagrees with them");
    assert.strictEqual(FilterableMeta.copyOfBlob({publicMetaObject: {name: "Team"}}), null, "and a copy alone indexes nothing");
    assert.strictEqual(FilterableMeta.copyOfBlob({publicMeta: b64("not json")}), null);
    assert.strictEqual(FilterableMeta.copyOfBlob("PUB"), null, "a plane that is not a blob at all is no field to read");
    assert.strictEqual(FilterableMeta.copyOfBlob(null), null);
    assert.strictEqual(FilterableMeta.copyOfBlob(undefined), null);
});
