import { describe, expect, test } from 'bun:test'

import {
  buildChatNodes,
  findProcessGroup,
  isGroupOpen,
  type BodyNode,
  type ChatNode,
  type GroupableChatItem,
  type ProcessNode,
} from '../src/renderer/src/utils/chat-groups'

interface Item extends GroupableChatItem {
  kind: string
  text?: string
  reasoning?: string
  tool?: {
    status?: string
    toolName?: string
    image?: {
      image_id?: string
      path: string
      mimeType: string
      width: number
      height: number
      viewed?: boolean
    } | { errorMessage: string }
  }
}

const user = (text: string): Item => ({ kind: 'user', text })
const assistant = (text: string, reasoning?: string): Item => ({
  kind: 'assistant',
  text,
  reasoning,
})
const tool = (status: string): Item => ({ kind: 'tool', tool: { status } })

const generatedImage = (id: string) => ({
  image_id: id,
  path: `/tmp/${id}.png`,
  mimeType: 'image/png',
  width: 640,
  height: 480,
})

const types = (nodes: ChatNode<Item>[]): string[] =>
  nodes.map((node) => node.type)

const asGroup = (node: ChatNode<Item> | undefined): ProcessNode<Item> => {
  if (!node || node.type !== 'process')
    throw new Error('expected a process node')
  return node
}

const asBody = (node: ChatNode<Item> | undefined): BodyNode => {
  if (!node || node.type !== 'body') throw new Error('expected a body node')
  return node
}

describe('buildChatNodes', () => {
  test('folds thinking + tool cards of one turn into a single group', () => {
    const nodes = buildChatNodes(
      [
        user('Do the thing'),
        assistant('', 'look at the code first'),
        tool('done'),
        tool('done'),
        assistant('Done.', 'final reasoning'),
      ],
      { streaming: false },
    )

    expect(types(nodes)).toEqual(['plain', 'process', 'body'])

    const group = asGroup(nodes[1])
    expect(group.index).toBe(1)
    // The answer keeps its own row, so the group range stops at the last process item.
    expect(group.lastIndex).toBe(3)
    expect(group.entries.map((entry) => entry.type)).toEqual([
      'thought',
      'tool',
      'tool',
      'thought',
    ])
    expect(group.live).toBe(false)

    const body = asBody(nodes[2])
    expect(body.index).toBe(4)
    expect(body.text).toBe('Done.')
    expect(body.streaming).toBe(false)
  })

  test('generated images render in the main timeline, after the process group', () => {
    const items: Item[] = [
      user('Draw a cat'),
      {
        kind: 'tool',
        tool: {
          status: 'done',
          toolName: 'generate_image',
          image: generatedImage('img_00000000000000000001'),
        },
      },
      assistant('Here it is.'),
    ]

    const nodes = buildChatNodes(items, { streaming: false })

    expect(types(nodes)).toEqual(['plain', 'process', 'image', 'body'])
    const image = nodes[2]
    if (image.type !== 'image') throw new Error('expected an image node')
    expect(image.image.image_id).toBe('img_00000000000000000001')
    expect(asGroup(nodes[1]).entries).toHaveLength(1)
  })

  test('view_image never adds a second image row for a generated image', () => {
    const image = generatedImage('img_00000000000000000002')
    const items: Item[] = [
      { kind: 'tool', tool: { status: 'done', toolName: 'generate_image', image } },
      { kind: 'tool', tool: { status: 'done', toolName: 'view_image', image } },
      assistant('Done.'),
    ]

    const nodes = buildChatNodes(items, { streaming: false })

    // Only the generated image renders; the view_image call stays a folded
    // tool card inside the process group.
    expect(types(nodes)).toEqual(['process', 'image', 'body'])
    expect(asGroup(nodes[0]).entries.map((entry) => entry.type)).toEqual([
      'tool',
      'tool',
    ])
  })

  test('a standalone view_image result stays in the process group (no image row)', () => {
    const image = { ...generatedImage('img_00000000000000000003'), viewed: true }
    const items: Item[] = [
      { kind: 'tool', tool: { status: 'done', toolName: 'view_image', image } },
      assistant('I can see it.'),
    ]

    const nodes = buildChatNodes(items, { streaming: false })

    expect(types(nodes)).toEqual(['process', 'body'])
    const group = asGroup(nodes[0])
    expect(group.entries).toHaveLength(1)
    const entry = group.entries[0]
    if (!entry || entry.type !== 'tool') throw new Error('expected a tool entry')
    // Rendering changed, data did not: the tool card's chips and
    // non-expandable summary still read the image metadata off this row.
    expect(entry.item.tool?.toolName).toBe('view_image')
    expect(entry.item.tool?.image).toEqual(image)
  })

  test('different generated images each get their own row', () => {
    const items: Item[] = [
      {
        kind: 'tool',
        tool: {
          status: 'done',
          toolName: 'generate_image',
          image: generatedImage('img_00000000000000000004'),
        },
      },
      {
        kind: 'tool',
        tool: {
          status: 'done',
          toolName: 'generate_image',
          image: generatedImage('img_00000000000000000006'),
        },
      },
    ]

    const nodes = buildChatNodes(items, { streaming: false })

    expect(types(nodes)).toEqual(['process', 'image', 'image'])
  })

  test('a body block closes the group, so a later run opens a new one', () => {
    const nodes = buildChatNodes(
      [
        assistant('Intro'),
        tool('done'),
        assistant('Middle'),
        tool('done'),
        assistant('Done'),
      ],
      { streaming: false },
    )

    expect(types(nodes)).toEqual(['body', 'process', 'body', 'process', 'body'])
    expect(asGroup(nodes[1]).index).toBe(1)
    expect(asGroup(nodes[3]).index).toBe(3)
  })

  test('user / file-change / compaction / system rows break the group', () => {
    const nodes = buildChatNodes(
      [
        tool('done'),
        user('next'),
        tool('done'),
        { kind: 'compaction', text: 'trimmed' },
        tool('done'),
      ],
      { streaming: false },
    )
    expect(types(nodes)).toEqual([
      'process',
      'plain',
      'process',
      'plain',
      'process',
    ])
  })

  test('legacy think tags also land in the process group, not the bubble', () => {
    // Assembled from char codes: the editor tooling mangles raw closing-tag literals.
    const open = `${String.fromCharCode(60)}think>`
    const close = `${String.fromCharCode(60)}/think>`
    const nodes = buildChatNodes([assistant(`${open}hmm${close}Answer`)], {
      streaming: false,
    })

    expect(types(nodes)).toEqual(['process', 'body'])
    const group = asGroup(nodes[0])
    expect(group.entries).toHaveLength(1)
    expect(group.entries[0]).toMatchObject({
      type: 'thought',
      reasoning: 'hmm',
    })
    expect(asBody(nodes[1]).text).toBe('Answer')
  })

  test('plan-only items stay body rows (the plan box is prose)', () => {
    const nodes = buildChatNodes([assistant('<PLAN>Do X</PLAN>')], {
      streaming: false,
    })

    expect(types(nodes)).toEqual(['body'])
    expect(asBody(nodes[0]).plan).toBe('Do X')
  })

  test('a streaming turn with no output yet puts the dots inside the group', () => {
    const live = buildChatNodes([assistant('')], { streaming: true })
    expect(types(live)).toEqual(['process'])
    expect(asGroup(live[0]).entries.map((entry) => entry.type)).toEqual([
      'dots',
    ])
    expect(asGroup(live[0]).live).toBe(true)

    // Same item once the run is over: nothing left to show.
    expect(buildChatNodes([assistant('')], { streaming: false })).toEqual([])
  })

  test('Worked vs Working…: running tools, streaming thoughts, and the tail gap', () => {
    expect(
      asGroup(buildChatNodes([tool('running')], { streaming: true })[0]).live,
    ).toBe(true)
    expect(
      asGroup(buildChatNodes([tool('done')], { streaming: false })[0]).live,
    ).toBe(false)

    // Run still streaming and the group is the timeline tail (between events).
    expect(
      asGroup(buildChatNodes([tool('done')], { streaming: true })[0]).live,
    ).toBe(true)

    // A trailing image is derived from the group; it must not end the live
    // state while the run is still streaming.
    const withImage: Item[] = [
      {
        kind: 'tool',
        tool: {
          status: 'done',
          toolName: 'generate_image',
          image: generatedImage('img_00000000000000000005'),
        },
      },
    ]
    const generated = buildChatNodes(withImage, { streaming: true })
    expect(types(generated)).toEqual(['process', 'image'])
    expect(asGroup(generated[0]).live).toBe(true)

    // The answer arrived → that segment is finished even while the run streams.
    const answered = buildChatNodes([tool('done'), assistant('Answer')], {
      streaming: true,
    })
    expect(asGroup(answered[0]).live).toBe(false)
    expect(asBody(answered[1]).streaming).toBe(true)

    // A streaming thought is live; the same thought once finished is not.
    const thinking = buildChatNodes([assistant('', 'weighing options')], {
      streaming: true,
    })
    expect(asGroup(thinking[0]).live).toBe(true)
    expect(
      asGroup(
        buildChatNodes([assistant('', 'weighed it')], { streaming: false })[0],
      ).live,
    ).toBe(false)
  })

  test('findProcessGroup locates the group wrapping a timeline index', () => {
    const nodes = buildChatNodes(
      [user('go'), tool('done'), tool('done'), assistant('Done')],
      { streaming: false },
    )

    expect(findProcessGroup(nodes, 1)?.key).toBe('process:1')
    expect(findProcessGroup(nodes, 2)?.key).toBe('process:1')
    // Plain rows and body rows are not hidden behind a group.
    expect(findProcessGroup(nodes, 0)).toBeUndefined()
    expect(findProcessGroup(nodes, 3)).toBeUndefined()
  })
})

describe('BodyNode.isFinal (copy button ownership)', () => {
  const bodies = (nodes: ChatNode<Item>[]): BodyNode[] =>
    nodes.filter((node): node is BodyNode => node.type === 'body')

  test('transitional narration before a tool call is not final', () => {
    const nodes = buildChatNodes(
      [
        user('Fix it'),
        assistant('Let me read the file first.'),
        tool('done'),
        assistant('Now I will run the tests.'),
        tool('done'),
        assistant('Fixed.'),
      ],
      { streaming: false },
    )

    const [first, second, last] = bodies(nodes)
    expect(first.isFinal).toBe(false)
    expect(second.isFinal).toBe(false)
    expect(last.isFinal).toBe(true)
  })

  test('a body followed by a tool call has no copy button even at the timeline tail', () => {
    const nodes = buildChatNodes(
      [user('Run the suite'), assistant('Running the tests now.'), tool('running')],
      { streaming: true },
    )

    expect(bodies(nodes).map((body) => body.isFinal)).toEqual([false])
  })

  test('every turn keeps a copy button on its own final answer', () => {
    const nodes = buildChatNodes(
      [
        user('First'),
        assistant('First answer.'),
        user('Second'),
        assistant('Checking.'),
        tool('done'),
        assistant('Second answer.'),
      ],
      { streaming: false },
    )

    expect(bodies(nodes).map((body) => body.isFinal)).toEqual([
      true,
      false,
      true,
    ])
  })

  test('non-tool rows after the answer do not revoke finality', () => {
    const nodes = buildChatNodes(
      [
        user('Go'),
        assistant('Done.'),
        { kind: 'file-changes' },
        { kind: 'compaction', text: 'trimmed' },
      ],
      { streaming: false },
    )

    expect(bodies(nodes).map((body) => body.isFinal)).toEqual([true])
  })

  test('consecutive body blocks: only the last one is final', () => {
    const nodes = buildChatNodes(
      [user('Go'), assistant('Part one.'), assistant('Part two.')],
      { streaming: false },
    )

    expect(bodies(nodes).map((body) => body.isFinal)).toEqual([false, true])
  })
})

describe('isGroupOpen', () => {
  test('an untouched group follows the run; a toggle pins it', () => {
    // No explicit choice → `live` decides: open while working, folded when done.
    expect(isGroupOpen(undefined, true)).toBe(true)
    expect(isGroupOpen(undefined, false)).toBe(false)
    // Once the user toggles, their choice wins even after the run finishes.
    expect(isGroupOpen(true, false)).toBe(true)
    expect(isGroupOpen(false, true)).toBe(false)
  })
})
