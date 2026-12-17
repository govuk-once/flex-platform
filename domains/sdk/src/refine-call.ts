// What the types hold a `call` route to, beside what refine.ts holds every route to. A call route
// answers with one gateway operation: its input is built from the route's params, query and body,
// and its data goes through the route's one success schema. Only the types see the operation's
// contract, so only they check that the input and the data fit it. checkDomain repeats the rest
// but whether the gateway has the operation, which createApp checks once it has the clients.

import type { PAYLOAD_FIELD } from "@repo/platform-contract/payload-field";
import type { input, output, ZodObject, ZodType } from "zod";

import type { SuccessStatusCode } from "./http.ts";
import type {
  HasField,
  IsNever,
  Problem,
  ResponsesOf,
  StatusCodesOf,
} from "./types.ts";

type ClientOf<Factory> = Factory extends () => infer Client ? Client : never;

// The client's function for the operation a call names.
type OperationFunction<Gateways, Call> =
  Call extends `${infer Name}.${infer Operation}`
    ? Name extends keyof Gateways
      ? Operation extends keyof ClientOf<Gateways[Name]>
        ? ClientOf<Gateways[Name]>[Operation]
        : never
      : never
    : never;

// What the operation takes. A client lets an input be left out where an empty object would do.
type OperationInput<Fn> = Fn extends (...args: infer Args) => unknown
  ? NonNullable<Args[0]>
  : never;

// The data of the operation's outcomes, from its response's success envelopes.
type OperationData<Fn> = Fn extends (
  ...args: never[]
) => Promise<infer Response>
  ? Extract<Response, { readonly ok: true }> extends {
      readonly data: infer Data;
    }
    ? Data
    : never
  : never;

type CallProblem<
  Gateways,
  Call extends string,
> = Call extends `${infer Name}.${infer Operation}`
  ? Name extends keyof Gateways & string
    ? Operation extends keyof ClientOf<Gateways[Name]> & string
      ? never
      : `operation "${Operation}" not found, gateway "${Name}" has no such operation`
    : `gateway "${Name}" not declared, must be a name the domain's gateways give`
  : 'invalid call, must be "<gateway>.<operation>"';

type CallNameCheck<Gateways, Call extends string> =
  IsNever<CallProblem<Gateways, Call>> extends true
    ? unknown
    : { readonly call: Problem<CallProblem<Gateways, Call>> };

/** Every call the domain's gateways can answer, as `"<gateway>.<operation>"`. */
export type CallNames<Gateways> = {
  [
    Name in keyof Gateways & string
  ]: `${Name}.${keyof ClientOf<Gateways[Name]> & string}`;
}[keyof Gateways & string];

type SealedCheck<Route> =
  HasField<Route, "sealed"> extends true
    ? {
        readonly sealed: Problem<"sealed not allowed, a call route has nowhere to give its value">;
      }
    : unknown;

type IsUnion<Type, All = Type> = Type extends unknown
  ? [All] extends [Type]
    ? false
    : true
  : never;

type SuccessStatuses<Route> = StatusCodesOf<Route> & SuccessStatusCode;

type SuccessCheck<Route> =
  IsNever<SuccessStatuses<Route>> extends true
    ? {
        readonly responses: Problem<"success missing, a call route declares one of 200, 201, 202 and 204">;
      }
    : true extends IsUnion<SuccessStatuses<Route>>
      ? {
          readonly responses: Problem<"more than one success, a call route declares one of 200, 201, 202 and 204">;
        }
      : unknown;

// The failures the SDK answers a gateway's error with by itself, which a route declares `null`.
type CallFailureStatus = 404 | 429;

type RefusedFailures<Route> = {
  [
    Status in Exclude<StatusCodesOf<Route>, SuccessStatusCode>
  ]: Status extends CallFailureStatus
    ? ResponsesOf<Route>[Status] extends null
      ? never
      : Status
    : Status;
}[Exclude<StatusCodesOf<Route>, SuccessStatusCode>];

type FailuresCheck<Route> =
  IsNever<RefusedFailures<Route>> extends true
    ? unknown
    : {
        readonly responses: Problem<`status ${RefusedFailures<Route>} not allowed, a call route's only failures are 404: null and 429: null`>;
      };

type ShapeOf<Route, Part extends "params" | "query"> = Route extends {
  readonly [Field in Part]: ZodObject<infer Shape>;
}
  ? Shape
  : Record<never, never>;

type Payload = typeof PAYLOAD_FIELD;

type SharedFields<Route> = keyof ShapeOf<Route, "params"> &
  keyof ShapeOf<Route, "query"> &
  string;

type PayloadFields<Route> = Extract<
  keyof ShapeOf<Route, "params"> | keyof ShapeOf<Route, "query">,
  Payload
>;

type FieldNamesCheck<Route> =
  IsNever<SharedFields<Route>> extends true
    ? IsNever<PayloadFields<Route>> extends true
      ? unknown
      : {
          readonly call: Problem<`field "${Payload}" not allowed in params or query, a call takes the body as ${Payload}`>;
        }
    : {
        readonly query: Problem<`field "${SharedFields<Route>}" also in params, a call's input takes each name once`>;
      };

type PartOutput<Route, Part extends "params" | "query"> = Route extends {
  readonly [Field in Part]: infer Schema extends ZodType;
}
  ? output<Schema>
  : Record<never, never>;

type BodyOutput<Route> = Route extends {
  readonly body: infer Schema extends ZodType;
}
  ? { readonly [Field in Payload]: output<Schema> }
  : Record<never, never>;

// An optional field is `T | undefined` in a schema's output and `?: T` in a contract, which
// exactOptionalPropertyTypes keeps apart. The client's JSON drops an undefined value, so the two
// are compared without it, at any depth. A string, number or boolean is left as it is: a branded
// one is also an object, and rebuilt as one it would no longer be a string.
type WithoutUndefined<Type> = Type extends string | number | boolean
  ? Type
  : Type extends readonly (infer Item)[]
    ? readonly WithoutUndefined<Item>[]
    : Type extends object
      ? {
          [Field in keyof Type]: WithoutUndefined<
            Exclude<Type[Field], undefined>
          >;
        }
      : Type;

// The input a call route builds: its params and query by name, and its body as the payload.
type BuiltInput<Route> = WithoutUndefined<
  PartOutput<Route, "params"> & PartOutput<Route, "query"> & BodyOutput<Route>
>;

// The fields a type names, without an index signature such as `Record<string, never>`'s.
type NamedFields<Type> = keyof {
  [
    Field in keyof Type as string extends Field
      ? never
      : number extends Field
        ? never
        : Field
  ]: Type[Field];
};

type RequiredFields<Type> = {
  [Field in keyof Type]-?: Record<never, never> extends Pick<Type, Field>
    ? never
    : Field;
}[keyof Type];

type ExtraFields<Built, Input> = Exclude<keyof Built, NamedFields<Input>> &
  string;

type MissingFields<Built, Input> = Exclude<RequiredFields<Input>, keyof Built> &
  string;

type InputCheck<Built, Input> =
  IsNever<ExtraFields<Built, Input>> extends false
    ? {
        readonly call: Problem<`input field "${ExtraFields<Built, Input>}" not taken by the operation, rename it or write a handler`>;
      }
    : IsNever<MissingFields<Built, Input>> extends false
      ? {
          readonly call: Problem<`input field "${MissingFields<Built, Input>}" missing, the operation needs it from params, query or body`>;
        }
      : [Built] extends [Input]
        ? unknown
        : {
            readonly call: Problem<"input does not fit the operation, a field's type differs from the one it takes">;
          };

type Widen<Type> = Type extends string
  ? string
  : Type extends number
    ? number
    : Type extends boolean
      ? boolean
      : Type;

// Whether a schema whose input is `Schema` reads only what `Data` has, field by field, comparing
// base types alone. A response schema is often stricter than a contract on purpose, such as an
// enum over an open string, and the schema checks the rest as the data arrives.
//
// The comparison stops eight levels down, each object and each array counting as one, and takes
// whatever is deeper. Without a limit, a recursive schema read against recursive data never
// ends, and the compiler refuses it as circular. The schema still checks every level at run time,
// and data it refuses is answered with a 502.
type Takes<Data, Schema, Depth extends 0[] = []> = unknown extends Schema
  ? true
  : Depth["length"] extends 8
    ? true
    : [NonNullable<Schema>] extends [readonly (infer SchemaItem)[]]
      ? [NonNullable<Data>] extends [readonly (infer DataItem)[]]
        ? Takes<DataItem, SchemaItem, [...Depth, 0]>
        : false
      : [NonNullable<Schema>] extends [object]
        ? [NonNullable<Data>] extends [object]
          ? false extends {
              [
                Field in keyof NonNullable<Schema>
              ]-?: Field extends keyof NonNullable<Data>
                ? Takes<
                    NonNullable<Data>[Field],
                    NonNullable<Schema>[Field],
                    [...Depth, 0]
                  >
                : undefined extends NonNullable<Schema>[Field]
                  ? true
                  : false;
            }[keyof NonNullable<Schema>]
            ? false
            : true
          : false
        : [Widen<NonNullable<Data>>] extends [Widen<NonNullable<Schema>>]
          ? true
          : false;

type DataCheck<Route, Data> = {
  [Status in SuccessStatuses<Route>]: ResponsesOf<Route>[Status] extends ZodType
    ? [Data] extends [null]
      ? {
          readonly responses: Problem<`status ${Status} must be null, the operation answers with no data`>;
        }
      : Takes<Data, input<ResponsesOf<Route>[Status]>> extends true
        ? unknown
        : {
            readonly responses: Problem<`status ${Status} schema reads what the operation's data does not have, or as another type`>;
          }
    : unknown;
}[SuccessStatuses<Route>];

// The input and the data are compared once the call names an operation, and the route's success
// is one status.
type ContractCheck<Route, Gateways, Call extends string> =
  IsNever<CallProblem<Gateways, Call>> extends true
    ? unknown extends SuccessCheck<Route>
      ? InputCheck<
          BuiltInput<Route>,
          OperationInput<OperationFunction<Gateways, Call>>
        > &
          DataCheck<Route, OperationData<OperationFunction<Gateways, Call>>>
      : unknown
    : unknown;

/** Every check a call route is held to, or `unknown` when it passes them all. */
export type CallRouteCheck<
  Route,
  Gateways,
  Call extends string,
> = CallNameCheck<Gateways, Call> &
  SealedCheck<Route> &
  SuccessCheck<Route> &
  FailuresCheck<Route> &
  FieldNamesCheck<Route> &
  ContractCheck<Route, Gateways, Call>;
