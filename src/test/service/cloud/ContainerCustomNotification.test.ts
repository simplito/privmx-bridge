/*!
PrivMX Bridge.
Copyright © 2024 Simplito sp. z o.o.

This file is part of the PrivMX Platform (https://privmx.dev).
This software is Licensed under the PrivMX Free License.

See the License for the specific language governing permissions and
limitations under the License.
*/

import "q2-test";
import { BaseContainerService } from "../../../service/cloud/BaseContainerService";
import { GroupRepository } from "../../../service/cloud/GroupRepository";
import { RepositoryFactory } from "../../../db/RepositoryFactory";
import { ActiveUsersMap } from "../../../cluster/master/ipcServices/ActiveUsers";
import { createMock, mock } from "../../testUtils/TestUtils";
import { AppException } from "../../../api/AppException";
import * as types from "../../../types";

/**
 * Who a custom notification sent to a Thread/Store/Inbox/StreamRoom may be addressed to.
 *
 * The check used to read `container.users` alone, so a manager who is not also listed as a user — and a member
 * of a grantee group — was refused with USER_DOES_NOT_HAVE_ACCESS_TO_CONTAINER, even though the notification
 * services fan an unaddressed event out to exactly those people. These pin the two lists back together.
 *
 * The cheap path matters as well: addressing direct members must not cost a group lookup, because every custom
 * event sent to a named recipient goes through here.
 */

const alice = "alice" as types.cloud.UserId;
const bob = "bob" as types.cloud.UserId;
const carol = "carol" as types.cloud.UserId;
const dave = "dave" as types.cloud.UserId;
const granteeGroupId = "GranteeGroupId" as types.group.GroupId;

const container = {
    users: [alice],
    managers: [bob],
    groups: [{groupId: granteeGroupId, role: "user" as types.cloud.ContainerRole}],
};

class ContainerService extends BaseContainerService {
    async checkRecipients(c: {users: types.cloud.UserId[], managers: types.cloud.UserId[], groups?: types.cloud.GroupGrant[]}, users?: types.cloud.UserId[]) {
        return this.assertCustomNotificationRecipients(c, users);
    }
}

/** Counts grantee lookups, so a test can say the check did not make one. */
function createService(groupMembers: types.cloud.UserId[]) {
    const repositoryFactory = createMock<RepositoryFactory>({});
    const groupRepository = createMock<GroupRepository>({});
    const calls = {getGranteeView: 0};
    mock(groupRepository, "getGranteeView", async () => {
        calls.getGranteeView++;
        return {
            groupsByUser: new Map(groupMembers.map(u => [u, [granteeGroupId]])),
            groupEpochs: new Map([[granteeGroupId, 1]]),
        };
    });
    mock(repositoryFactory, "createGroupRepository", () => groupRepository);
    const service = new ContainerService(repositoryFactory, createMock<ActiveUsersMap>({}), "localhost" as types.core.Host);
    return {service, calls};
}

async function refuses(call: Promise<void>) {
    try {
        await call;
    }
    catch (e) {
        expect(AppException.is(e, "USER_DOES_NOT_HAVE_ACCESS_TO_CONTAINER")).toBe(true);
        return;
    }
    expect(true).toBeFalsy();
}

it("accepts a manager who is not also on the users list", async () => {
    const {service, calls} = createService([]);
    await service.checkRecipients(container, [bob]);
    expect(calls.getGranteeView).toBe(0);
});

it("accepts a user of the container", async () => {
    const {service, calls} = createService([]);
    await service.checkRecipients(container, [alice]);
    expect(calls.getGranteeView).toBe(0);
});

it("accepts a member of a group granted on the container", async () => {
    const {service, calls} = createService([carol]);
    await service.checkRecipients(container, [alice, bob, carol]);
    expect(calls.getGranteeView).toBe(1);
});

it("refuses somebody the container does not reach", async () => {
    const {service} = createService([carol]);
    await refuses(service.checkRecipients(container, [bob, dave]));
});

it("refuses a stranger on a container that grants no groups", async () => {
    const {service} = createService([]);
    await refuses(service.checkRecipients({users: [alice], managers: [bob]}, [carol]));
});

it("costs no group lookup when the event is addressed to everybody", async () => {
    const {service, calls} = createService([]);
    await service.checkRecipients(container, undefined);
    await service.checkRecipients(container, []);
    expect(calls.getGranteeView).toBe(0);
});

it("addresses a 16k roster out of a Set, not a scan per recipient", async () => {
    const roster = Array.from({length: 16384}, (_, i) => `member-${i}` as types.cloud.UserId);
    const {service, calls} = createService([]);
    await service.checkRecipients({users: roster, managers: [bob]}, roster);
    expect(calls.getGranteeView).toBe(0);
});
