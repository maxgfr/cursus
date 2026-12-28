import { describe, expect, test } from 'bun:test'
import { pastedHtml, pastedText, setApart } from './paste'

describe('text copied from a page, Word or Google Docs', () => {
  const cases: readonly [name: string, html: string, md: string][] = [
    ['a bold term with its full stop', '<p><b>Définition.</b>La suite</p>', '**Définition.**La suite'],
    [
      'a link is its text',
      '<p>Voir <a href="https://e.com" style="color:blue">la <b>source</b></a>.</p>',
      'Voir la **source**.',
    ],
    ['pictures of the page go', '<p>a<img src="https://e.com/x.png" alt="x"></p>', 'a'],
    [
      'Google Docs: its plain <b> around everything, bold as a style',
      '<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1"><p><span style="font-weight:700">Cellule.</span><span style="font-weight:400">Unité</span></p><p><span>du vivant</span></p></b>',
      '**Cellule.**Unité\n\ndu vivant',
    ],
    [
      'touching bold runs are one',
      '<p><span style="font-weight:700">Le </span><span style="font-weight:bold">mot</span> clé</p>',
      '**Le mot** clé',
    ],
    ['bold over several paragraphs', '<b><p>un</p><p>deux</p></b>', '**un**\n\n**deux**'],
    ['italic with its full stop', '<p><i>Mot.</i>Suite</p>', '*Mot*.Suite'],
    ['bold and italic', '<p><b><i>mot</i></b> x</p>', '***mot*** x'],
    ['struck and highlighted', '<p><s>a</s> <mark>b</mark></p>', '~~a~~ ==b=='],
    ['lists, nested', '<ul><li>a<ul><li>b</li></ul></li><li><p>c</p></li></ul>', '- a\n  - b\n- c'],
    ['numbered from its start', '<ol start="3"><li>a</li><li>b</li></ol>', '3. a\n4. b'],
    [
      'Word: no style sheet, its list paragraphs as a list',
      '<html><head><style>p{color:red}</style></head><body><p class=MsoNormal><b>Titre</b></p><p class=MsoListParagraph><![if !supportLists]><span style="mso-list:Ignore">·<span>&nbsp;&nbsp;</span></span><![endif]>un</p><p class=MsoListParagraph><![if !supportLists]><span style="mso-list:Ignore">·<span>&nbsp;&nbsp;</span></span><![endif]>deux</p></body></html>',
      '**Titre**\n\n- un\n- deux',
    ],
    [
      'a table',
      '<table><tbody><tr><td><p>a</p></td><td>b</td></tr><tr><td>1|2</td><td></td></tr></tbody></table>',
      '| a | b |\n| --- | --- |\n| 1\\|2 |  |',
    ],
    ['words that are Markdown already', '<p>un **mot.** et <b>x</b></p>', 'un **mot.** et **x**'],
    ['stars that mean nothing stay stars', '<p><b>a</b> 2*3*4</p>', '**a** 2\\*3\\*4'],
    ['code is kept as written', '<p><b>a</b> <code>**x**</code></p>', '**a** `**x**`'],
    [
      'exponents and indices',
      '<p><b>E</b> = mc<sup>2</sup>, H<sub>2</sub>O, 1<sup>er</sup></p>',
      '**E** = mc², H₂O, 1er',
    ],
    ['an address as written', '<p><b>x</b> https://e.com/a_b_c</p>', '**x** https://e.com/a_b_c'],
    [
      'a list in a cell',
      '<table><tr><td>a</td><td>b</td></tr><tr><td><ul><li>x</li><li>y</li></ul></td><td>1<br>2</td></tr></table>',
      '| a | b |\n| --- | --- |\n| x • y | 1 2 |',
    ],
    ['a heading in bold', '<h2><b>Titre</b></h2><p>x</p>', '## **Titre**\n\nx'],
  ]
  for (const [name, html, md] of cases) test(name, () => expect(pastedHtml(html)).toBe(md))
})

describe('text copied from a PDF', () => {
  test('lines cut by the page are joined, a cut word is whole again', () => {
    expect(
      pastedText(
        'La mitochondrie est un organite présent dans la plu-\npart des cellules eucaryotes. Elle produit l’éner-\ngie de la cellule sous forme d’ATP.\n\nElle a son propre ADN.',
      ),
    ).toBe(
      'La mitochondrie est un organite présent dans la plupart des cellules eucaryotes. Elle produit l’énergie de la cellule sous forme d’ATP.\n\nElle a son propre ADN.',
    )
  })

  test('a compound word keeps its hyphen', () => {
    expect(pastedText('Ce phénomène est relativement rare mais peut-\nêtre plus fréquent qu’on ne le croit.')).toBe(
      'Ce phénomène est relativement rare mais peut-être plus fréquent qu’on ne le croit.',
    )
  })

  test('ligatures and bullets, a bullet alone on its line too', () => {
    expect(pastedText('Déﬁnition\n• premier\n◦ second\n•\ntroisième')).toBe(
      'Définition\n- premier\n- second\n- troisième',
    )
    expect(pastedText('• seul')).toBe('- seul')
  })

  test('an item cut by the page goes on; the next one starts its own line', () => {
    expect(pastedText('• Un premier point assez long pour que la page le\ncoupe en deux\n• Un second point')).toBe(
      '- Un premier point assez long pour que la page le coupe en deux\n- Un second point',
    )
  })

  test('verses, short lines, code and Markdown stay as they are', () => {
    for (const text of [
      'Demain, dès l’aube, à l’heure où blanchit la campagne,\nJe partirai. Vois-tu, je sais que tu m’attends.\nJ’irai par la forêt, j’irai par la montagne.',
      'Paris\nLyon\nmarseille',
      'function add(a, b) {\n  return a + b + somethingRatherLongHere;\n}',
      '- un premier point écrit en Markdown ici\n- un second point écrit en Markdown ici',
      '| une colonne assez longue | une autre |\n| --- | --- |\n| a | b |',
      'one line',
    ]) {
      expect(pastedText(text)).toBe(text)
    }
  })
})

test('a pasted block gets lines of its own; words go where the caret is', () => {
  const table = '| a | b |\n| --- | --- |\n| 1 | 2 |'
  expect(setApart(table, '', '')).toBe(`${table}\n\n`)
  expect(setApart('- a\n- b', 'Liste : ', '')).toBe('\n\n- a\n- b')
  expect(setApart('- a\n- b', '', '')).toBe('- a\n- b')
  expect(setApart('- a\n- b', 'x ', ' y')).toBe('\n\n- a\n- b\n\n')
  expect(setApart('mot', 'un ', ' ici')).toBe('mot')
})
