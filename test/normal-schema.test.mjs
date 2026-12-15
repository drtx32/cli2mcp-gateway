import test from 'node:test';
import assert from 'node:assert/strict';
import {buildArgv, discoverTools, parseSubcommandSchema, toInputSchema} from '../src/help-parser.js';

test('Normal CLI leaf includes descriptions and required fields without synthetic help', async () => {
  const result = await discoverTools('test-cli', null, {
    captureHelpFn: async (_bin, path) => !path.length ? 'Usage: test-cli <command>\n\nCommands:\n  draft_create  Prepare an unpublished draft'
      : 'Usage: test-cli draft_create\n\nPrepare an unpublished draft. Omit confirm to preview.\n\nFlags:\n  --title string    Draft title [required]\n  --content string    Full HTML [required]\n  --cover-media-id string    Asset identifier [required]\n  --author string    Optional byline\n  --confirm string    Exact approval token [mcp-confirm-token]\n'
  });
  const tool = result.find(x=>x.name==='test-cli_draft_create');
  assert.ok(tool);
  assert.equal(tool.description, 'Prepare an unpublished draft. Omit confirm to preview.');
  assert.deepEqual(tool.inputSchema.required, ['title','content','cover-media-id']);
  assert.equal(tool.inputSchema.properties.author.description, 'Optional byline');
  assert.deepEqual(tool.inputSchema.properties.confirm, {type:'string',description:'Exact approval token'});
  assert.throws(()=>buildArgv(tool.dispatch.shape,{author:'Research',confirm:true}), /Missing required parameters: title, content, cover-media-id/);
  const args={title:'test',content:'<p>test</p>','cover-media-id':'sample',author:'Research'};
  assert.deepEqual(buildArgv(tool.dispatch.shape,args),['--title','test','--content','<p>test</p>','--cover-media-id','sample','--author','Research']);
  assert.throws(()=>buildArgv(tool.dispatch.shape,{...args,confirm:true}), /omit it for the first call/);
  assert.throws(()=>buildArgv(tool.dispatch.shape,{...args,confirm:'true'}), /omit it for the first call/);
  assert.deepEqual(buildArgv(tool.dispatch.shape,{...args,confirm:'fixture-token'}).slice(-2), ['--confirm','fixture-token']);
});

test('Typer boxed options carry the inline text and required marker', () => {
  const text=[
    ' Usage: demo draft create [OPTIONS]',
    '╭─ Options ──────────────────────────────────────────────────────────────╮',
    '│ *  --title       TEXT     Full title [required]                        │',
    '│    --author      TEXT     Research author                             │',
    '│                           Use the handbook name.                      │',
    '╰───────────────────────────────────────────────────────────────────────╯'
  ].join('\n');
  const schema=toInputSchema(parseSubcommandSchema(text,['draft','create']));
  assert.deepEqual(schema.required,['title']);
  assert.equal(schema.properties.title.description,'Full title');
  assert.equal(schema.properties.author.description,'Research author Use the handbook name.');
});

test('Typer Rich aliases with an inline value keep the long name canonical', () => {
  const text = [
    ' Usage: demo greet [OPTIONS]',
    '╭─ Options ──────────────────────────────────────────────────────────────╮',
    '│    --name -n TEXT  Person name                                        │',
    '╰───────────────────────────────────────────────────────────────────────╯'
  ].join('\n');
  const shape = parseSubcommandSchema(text, ['greet']);
  const schema = toInputSchema(shape);

  assert.deepEqual(Object.keys(schema.properties), ['name']);
  assert.deepEqual(buildArgv(shape, { name: 'Alice' }), ['--name', 'Alice']);
});
