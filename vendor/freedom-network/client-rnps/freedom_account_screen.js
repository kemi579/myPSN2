// Prototype for the NPXS40009 Hermes 89 account app. This is not installed.
// The host must provide a verified account handoff before mounting this form.
function createFreedomAccountScreen(React, Native, options) {
  const {endpointBase, onBound, onLocal, canSubmit} = options;
  const {View, Text, TextInput, TouchableOpacity} = Native;
  const h = React.createElement;

  function FreedomAccountScreen() {
    const [mode, setMode] = React.useState('login');
    const [onlineId, setOnlineId] = React.useState('');
    const [password, setPassword] = React.useState('');
    const [inviteCode, setInviteCode] = React.useState('');
    const [error, setError] = React.useState('');
    const [busy, setBusy] = React.useState(false);

    function submit() {
      if (busy || !canSubmit) return;
      const id = onlineId.trim();
      if (!id || !password) {
        setError('Enter your Freedom ID and password.');
        return;
      }
      setBusy(true);
      setError('');
      const path = mode === 'register' ? 'register' : 'login';
      const body = {onlineId: id, password};
      if (path === 'register' && inviteCode.trim()) body.inviteCode = inviteCode.trim();
      return Promise.resolve()
        .then(() => fetch(endpointBase + '/freedom/api/console/' + path, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify(body),
        }))
        .then(response => response.json().then(result => ({response, result})))
        .then(({response, result}) => {
          if (!response.ok || !result.npToken || !result.user || !result.user.accountId) {
            setError(result.error || 'Freedom sign-in failed. Please try again.');
            return;
          }
          setPassword('');
          return onBound(result);
        })
        .catch(() => setError('Freedom is unavailable. Try again or create a local user.'))
        .then(() => setBusy(false));
    }

    function action(label, handler, disabled) {
      return h(TouchableOpacity, {onPress: handler, disabled: disabled}, h(Text, null, label));
    }
    return h(View, null,
      h(Text, null, 'Freedom Network'),
      h(Text, null, mode === 'login' ? 'Sign in to Freedom' : 'Create a Freedom account'),
      !canSubmit ? h(Text, null, 'Freedom sign-in is being connected.') : null,
      h(TextInput, {value: onlineId, onChangeText: setOnlineId, placeholder: 'Freedom ID', autoCapitalize: 'none', editable: !!canSubmit}),
      h(TextInput, {value: password, onChangeText: setPassword, placeholder: 'Password', secureTextEntry: true, editable: !!canSubmit}),
      mode === 'register'
        ? h(TextInput, {value: inviteCode, onChangeText: setInviteCode, placeholder: 'Invite code', autoCapitalize: 'none', editable: !!canSubmit})
        : null,
      error ? h(Text, {accessibilityRole: 'alert'}, error) : null,
      action(busy ? 'Connecting...' : mode === 'login' ? 'Sign In' : 'Create Account', submit, busy || !canSubmit),
      action(mode === 'login' ? 'Create a Freedom account' : 'I have a Freedom account',
        () => { setMode(mode === 'login' ? 'register' : 'login'); setError(''); }, busy),
      action('Create a local user', onLocal, busy));
  }
  return FreedomAccountScreen;
}

global.FreedomAccountScreenFactory = createFreedomAccountScreen;
