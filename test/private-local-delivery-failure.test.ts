import { expect, it } from "vitest";
import { ShiitakeError } from "@fungi.computer/session-wire";
import { MachineLinkPostUnavailable } from "@fungi.computer/seam/machine-link-protocol";
import {
  deliveryCanHeal,
  ReceiverUnavailable,
} from "../src/private-local-delivery-failure.js";

const coded = (code: string, result?: { errno?: number; errcode?: number }) =>
  Object.assign(new Error("failure"), { code }, result);

it.each([
  new ReceiverUnavailable("Local service is stopping"),
  new MachineLinkPostUnavailable({ reason: "closed" }),
  new ShiitakeError("store", "unavailable", "busy"),
  new ShiitakeError("store", "storage_pressure", "full"),
  new ShiitakeError("model", "rejected", "no model is signed in"),
  coded("ENOSPC"),
  coded("SQLITE_BUSY", { errno: 5 }),
  coded("ERR_SQLITE_ERROR", { errcode: 13 }),
  new Error("wrapped", { cause: coded("EMFILE") }),
  new ShiitakeError(
    "store",
    "unavailable",
    "admission",
    undefined,
    coded("ERR_SQLITE_ERROR", { errcode: 5 }),
  ),
  new ShiitakeError(
    "store",
    "rejected",
    "listing",
    undefined,
    coded("SQLITE_BUSY", { errno: 5 }),
  ),
  new ShiitakeError(
    "store",
    "unavailable",
    "admission",
    undefined,
    new ReceiverUnavailable("Local Post is not open"),
  ),
])("keeps a letter for a failure that can heal: %s", (cause) => {
  expect(deliveryCanHeal(cause)).toBe(true);
});

it.each([
  new Error("anything else"),
  new TypeError("a bad value"),
  new ShiitakeError("contract", "invalid", "bad metadata"),
  new ShiitakeError("contract", "conflict", "Request id conflicts"),
  coded("ERR_SQLITE_ERROR", { errcode: 19 }),
  coded("ERR_INVALID_ARG_TYPE"),
  "a thrown string",
  new ShiitakeError(
    "store",
    "unavailable",
    "admission",
    undefined,
    new Error("a value that never fits"),
  ),
])("refuses a letter for a failure that cannot: %s", (cause) => {
  expect(deliveryCanHeal(cause)).toBe(false);
});
