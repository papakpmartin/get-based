<script lang="ts">
  import { onMount } from 'svelte';
  import type { GarminPromptSpec, GarminPromptAnswer } from '../../wearables-settings-contract.js';
  import { WEARABLES_BUTTON, WEARABLES_BUTTON_TONE, WEARABLES_DIALOG, WEARABLES_HELP, WEARABLES_INPUT } from '../../wearables-settings-classes.js';

  let { spec, finish }: { spec: GarminPromptSpec; finish: (answer: GarminPromptAnswer | null) => void } = $props();
  let dialog: HTMLDialogElement;
  let form: HTMLFormElement;
  let settled = $state(false);

  function clear() {
    for (const input of form.querySelectorAll('input')) input.value = '';
  }
  function settle(answer: GarminPromptAnswer | null) {
    if (settled) return;
    settled = true;
    clear();
    finish(answer);
  }
  function cancel(event: Event) {
    event.preventDefault(); event.stopPropagation();
    settle(null);
  }
  function submit(event: SubmitEvent) {
    event.preventDefault(); event.stopPropagation();
    if (settled || !form.reportValidity()) return;
    const value = (type: string) => form.querySelector<HTMLInputElement>(`input[type="${type}"]`)!.value;
    settle(spec.kind === 'credentials'
      ? { kind: 'credentials', email: value('email').trim(), password: value('password') }
      : { kind: 'mfa', code: value('text') });
  }
  onMount(() => {
    const previous = document.activeElement;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') cancel(event);
    };
    dialog.addEventListener('keydown', escape);
    form.addEventListener('submit', submit);
    try {
      dialog.showModal();
      form.querySelector('input')?.focus();
    } catch { settle(null); }
    return () => {
      dialog.removeEventListener('keydown', escape);
      form.removeEventListener('submit', submit);
      clear();
      if (dialog.open) dialog.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  });
</script>

<dialog bind:this={dialog} class={WEARABLES_DIALOG} aria-labelledby="garmin-title" oncancel={cancel} onclose={cancel}>
  <form bind:this={form} method="dialog" class="gb:wearables:flex gb:wearables:flex-col gb:wearables:gap-4">
    <h3 id="garmin-title" class="gb:wearables:m-0">Garmin Connect</h3>
    {#if spec.kind === 'credentials'}
      <label>Email<input class={WEARABLES_INPUT} type="email" autocomplete="username" maxlength="254" required /></label>
      <label>Password<input class={WEARABLES_INPUT} type="password" autocomplete="current-password" maxlength="1024" required /></label>
    {:else}
      <p role="status" class={WEARABLES_HELP} id="garmin-method">
        {spec.method === 'sms' ? 'Check your text messages.' : spec.method === 'email' ? 'Check your email.' : 'Use the verification code from Garmin.'}
        Sign-in expires at {new Date(spec.expiresAt).toLocaleTimeString()}.
      </p>
      {#if spec.error}<p role="alert" id="garmin-error" class="gb:wearables:text-danger">Incorrect code. Try again.</p>{/if}
      <label>Verification code<input class={WEARABLES_INPUT} type="text" inputmode="numeric" autocomplete="one-time-code" pattern={'[0-9]{4,10}'} maxlength="10" required aria-describedby={spec.error ? 'garmin-method garmin-error' : 'garmin-method'} /></label>
    {/if}
    <div class="gb:wearables:flex gb:wearables:justify-end gb:wearables:gap-2">
      <button type="button" class={`${WEARABLES_BUTTON} ${WEARABLES_BUTTON_TONE.secondary}`} onclick={cancel}>Cancel</button>
      <button type="submit" class={`${WEARABLES_BUTTON} ${WEARABLES_BUTTON_TONE.primary}`} disabled={settled}>{spec.kind === 'credentials' ? 'Sign in' : 'Verify'}</button>
    </div>
  </form>
</dialog>
