const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'freedom_account_screen.js'), 'utf8');

function harness(response, canSubmit = true) {
  const calls = [];
  const state = [];
  let cursor = 0;
  let bound;
  let local = false;
  const React = {
    createElement(type, props, ...children) { return {type, props: props || {}, children}; },
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], value => { state[index] = value; }];
    },
  };
  const Native = {View: 'View', Text: 'Text', TextInput: 'TextInput', TouchableOpacity: 'TouchableOpacity'};
  const sandbox = {
    global: {},
    fetch: async (url, options) => {
      calls.push({url, options});
      return {ok: true, json: async () => response};
    },
  };
  vm.runInNewContext(source, sandbox);
  const Screen = sandbox.global.FreedomAccountScreenFactory(
    React, Native, {
      endpointBase: 'https://freedom.example',
      onBound: async result => { bound = result; },
      onLocal: () => { local = true; },
      canSubmit,
    });
  function render() { cursor = 0; return Screen(); }
  function nodes(tree, type) {
    const found = [];
    function visit(node) {
      if (!node || typeof node !== 'object') return;
      if (node.type === type) found.push(node);
      for (const child of node.children || []) visit(child);
    }
    visit(tree);
    return found;
  }
  function press(tree, label) {
    const button = nodes(tree, 'TouchableOpacity').find(node => node.children[0].children[0] === label);
    assert.ok(button, `missing action ${label}`);
    return button.props.onPress();
  }
  return {render, nodes, press, calls, get bound() { return bound; }, get local() { return local; }};
}

test('Freedom login submits credentials and passes bound account to host', async () => {
  const result = {npToken: 'native', user: {accountId: '123', onlineId: 'Tester'}};
  const app = harness(result);
  let tree = app.render();
  const inputs = app.nodes(tree, 'TextInput');
  inputs[0].props.onChangeText(' Tester ');
  inputs[1].props.onChangeText('secret');
  tree = app.render();
  await app.press(tree, 'Sign In');
  assert.equal(app.calls[0].url, 'https://freedom.example/freedom/api/console/login');
  assert.equal(JSON.parse(app.calls[0].options.body).onlineId, 'Tester');
  assert.equal(JSON.parse(app.calls[0].options.body).password, 'secret');
  assert.equal(app.bound, result);
});

test('registration includes invite code and local creation stays available', async () => {
  const app = harness({npToken: 'native', user: {accountId: '234'}});
  let tree = app.render();
  app.press(tree, 'Create a Freedom account');
  tree = app.render();
  const inputs = app.nodes(tree, 'TextInput');
  inputs[0].props.onChangeText('NewUser');
  inputs[1].props.onChangeText('secret');
  inputs[2].props.onChangeText('invite');
  tree = app.render();
  await app.press(tree, 'Create Account');
  assert.equal(app.calls[0].url, 'https://freedom.example/freedom/api/console/register');
  assert.equal(JSON.parse(app.calls[0].options.body).inviteCode, 'invite');
  app.press(app.render(), 'Create a local user');
  assert.equal(app.local, true);
});

test('unbound route probe cannot accept credentials or submit a request', async () => {
  const app = harness({}, false);
  const tree = app.render();
  assert.equal(app.nodes(tree, 'TextInput')[0].props.editable, false);
  await app.press(tree, 'Sign In');
  assert.equal(app.calls.length, 0);
  app.press(tree, 'Create a local user');
  assert.equal(app.local, true);
});
