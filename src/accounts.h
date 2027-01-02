/* PS5 Account Tools — unified account view.
 *
 * Joins the local login users with their offline-activation slot and NP
 * sign-in state into a single list, and dispatches per-account actions
 * (activate / deactivate / sign-in / sign-out). All in-process.
 */

#pragma once

#include <stdint.h>

/* JSON: {"ok":true,"accounts":[{...}, ...]}. Caller frees. */
char *accounts_list_json(void);

/* action = "activate" | "deactivate" | "signin" | "signout" | "setname".
   custom_id: for "activate", use this account ID instead of auto-generating
               (pass 0 to auto-generate from username).
   confirm: for "deactivate", set when the caller has confirmed the warning
            about existing saves/licenses being tied to the account ID.
   new_name: for "setname", the new profile name (1-23 printable chars);
            also rewrites the activation slot's stored name so the account
            stays findable after the rename.
   Returns {"ok":bool,"message":"...","account":{...}}, or for a deactivation
   blocked pending confirmation {"ok":false,"needsConfirm":true,...,"content":{...}}.
   Caller frees. */
char *accounts_action(const char *action, uint32_t user_id, uint64_t custom_id,
                      int confirm, const char *new_name);
