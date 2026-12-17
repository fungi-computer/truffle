import {
  Cli,
  isCancel,
  type Option,
  type PasswordOptions,
  type TextOptions,
} from "@fungi.computer/lantern";
import type { AuthEvent, AuthInteraction } from "@earendil-works/pi-ai";

/**
 * Pi's `AuthEvent` carries no provider name. `auth-cli.ts#login` knows the
 * chosen provider before Pi's own login() runs, and stamps this one
 * optional, bounded property onto the `auth_url` event it forwards so the
 * heading below can read it; Pi's event shape otherwise stays exactly as Pi
 * defines it. `notify` below is declared to accept it directly (TS checks
 * object-literal methods bivariantly, same as `AuthInteraction`'s own method
 * signature), so reading it needs no cast.
 */
type NotifiedEvent = AuthEvent & { readonly providerLabel?: string };

const defaultAuthUrlInstructions =
  "Waiting for the browser… If it doesn't return, paste the final redirect URL here.";

/** Pi owns provider flows and credentials; Clack owns only their presentation. */
export function linearAuthInteraction(
  interactive: boolean,
  cli = new Cli({ brand: "fungi", interactive }),
): AuthInteraction {
  let browserWait = false;
  return {
    async prompt(prompt) {
      if (!interactive && prompt.type === "manual_code") {
        cli.info(
          "Paste fallback needs a terminal. Waiting up to 2 minutes for the browser callback…",
        );
        const deadline = AbortSignal.timeout(120_000);
        const signal =
          prompt.signal === undefined
            ? deadline
            : AbortSignal.any([prompt.signal, deadline]);
        return new Promise<string>((_resolve, reject) => {
          const abort = () => {
            reject(
              new Error(
                deadline.aborted
                  ? "Browser sign-in timed out. Run fungi login to try again."
                  : "Browser callback finished or login was cancelled.",
              ),
            );
          };
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      }
      if (!interactive)
        throw new Error(
          "This choice needs an interactive terminal; pass --provider <id> instead. No credentials were changed.",
        );
      const options: PasswordOptions = {
        message: prompt.message,
      };
      if (prompt.signal !== undefined) options.signal = prompt.signal;
      let answer: string | symbol;
      if (prompt.type === "select") {
        answer = await cli.select({
          ...options,
          options: prompt.options.map((option) => {
            const choice: Option<string> = {
              value: option.id,
              label: option.label,
            };
            if (option.description !== undefined)
              choice.hint = option.description;
            return choice;
          }),
        });
      } else if (prompt.type === "secret") {
        answer = await cli.password({
          ...options,
          validate: (value) =>
            (value ?? "").trim() === ""
              ? "Enter a key, or press Esc to go back."
              : undefined,
        });
      } else if (prompt.type === "manual_code") {
        answer = await cli.password(options);
      } else {
        const textOptions: TextOptions = { ...options };
        if (prompt.placeholder !== undefined)
          textOptions.placeholder = prompt.placeholder;
        answer = await cli.text(textOptions);
      }
      if (prompt.type === "manual_code") {
        if (browserWait && isCancel(answer) && !prompt.signal?.aborted)
          cli.cancel("Cancelled. Browser sign-in stopped.");
        browserWait = false;
      }
      if (isCancel(answer))
        throw new DOMException("Login cancelled.", "AbortError");
      return answer;
    },
    notify(event: NotifiedEvent) {
      switch (event.type) {
        case "auth_url": {
          browserWait = true;
          const heading =
            event.providerLabel === undefined
              ? "Sign in"
              : `Sign in to ${event.providerLabel}`;
          // The hyperlink line carries the whole URL in its OSC 8 escape; the
          // URL itself follows as one framed, unbroken line for copying.
          cli.info(heading);
          cli.info(cli.link("Open sign-in page", event.url));
          cli.literal(event.url);
          cli.info(
            event.instructions === undefined
              ? defaultAuthUrlInstructions
              : `Waiting for the browser… ${event.instructions}`,
          );
          break;
        }
        case "device_code":
          cli.info(
            `Open ${event.verificationUri}\nEnter code: ${event.userCode}`,
          );
          break;
        case "info":
          cli.info(
            [
              event.message,
              ...(event.links ?? []).map((link) => link.url),
            ].join("\n"),
          );
          break;
        case "progress":
          cli.step(event.message);
      }
    },
  };
}
