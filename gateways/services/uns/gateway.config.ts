import { defineGateway } from "@repo/gateway-config";
import {
  apiKey,
  fromSecret,
  openapiRest,
  sigV4,
} from "@repo/gateway-driver-openapi-rest";

// Whose notifications and groups a call reads or changes. UNS keys both by the ID a user's
// notifications are pushed to, which the gateway sets from the caller token.
const FOR_CALLER = { pushId: "pushId" } as const;
const PUSH_ID = { pushId: { in: "query", name: "pushID" } } as const;
const NOTIFICATION = {
  notificationId: { in: "path", name: "notificationID" },
  ...PUSH_ID,
} as const;

export default defineGateway({
  id: "uns",
  description: "Unified Notification Service gateway",
  driver: openapiRest({
    // Pinned to a commit, not to a branch: the schemas are derived from what this names, and a
    // branch names something else tomorrow. Moving it on to a later one is how this gateway takes a
    // newer UNS.
    spec: "https://raw.githubusercontent.com/govuk-once/gds-unified-notification-service/a0544d1632316efaff252ef2436501310f79f8a4/docs/flex/openapi.yml",
    // Where UNS is and what Flex authenticates with are UNS's, in a secret UNS provides in its own
    // shape. Its private API Gateway takes the key and a signature as the role UNS grants Flex,
    // assumed through STS; the key is set first, so the signature covers it.
    target: fromSecret("privateApiUrl"),
    auth: [
      apiKey({ header: "x-api-key", key: fromSecret("apiKey") }),
      sigV4({
        service: "execute-api",
        region: fromSecret("region"),
        role: {
          arn: fromSecret("roleArn"),
          // The session Flex has always assumed the role as, so UNS's audit trail reads the same.
          sessionName: "uns-consumer-session",
        },
      }),
    ],
  }),
  operations: {
    getNotifications: {
      description: "Read a user's notifications",
      upstream: "GET /notifications",
      parameters: PUSH_ID,
      secure: FOR_CALLER,
    },
    getNotification: {
      description: "Read one of a user's notifications",
      upstream: "GET /notifications/{notificationID}",
      parameters: NOTIFICATION,
      secure: FOR_CALLER,
    },
    deleteNotification: {
      description: "Delete one of a user's notifications",
      upstream: "DELETE /notifications/{notificationID}",
      parameters: NOTIFICATION,
      secure: FOR_CALLER,
    },
    updateNotificationStatus: {
      description: "Mark one of a user's notifications as read or unread",
      upstream: "PATCH /notifications/{notificationID}/status",
      parameters: NOTIFICATION,
      secure: FOR_CALLER,
    },
    getGroups: {
      description: "Read the groups a user belongs to",
      upstream: "GET /v1/groups",
      parameters: PUSH_ID,
      secure: FOR_CALLER,
    },
    modifyGroups: {
      description:
        "Join or leave groups, and read the groups a user then belongs to",
      upstream: "POST /v1/groups",
      parameters: PUSH_ID,
      secure: FOR_CALLER,
    },
  },
});
