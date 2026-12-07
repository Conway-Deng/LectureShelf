#!/usr/bin/env node
// Generates self-contained university demo PDFs into
// public/samples/demo-course/ for judge demos & first-run onboarding.
// Uses pure Type-1 PDF-1.4 fonts (Helvetica, Helvetica-Bold, Courier)
// and clean vector styling so pdfjs-dist renders crisp full pages and
// extracts exact physical page text for golden citation highlighting.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outDir = path.join(root, 'public', 'samples', 'demo-course');

const escPdf = (str) => String(str).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

function renderPageOps(pageSpec, courseHeader, pageNum, totalPages, footer) {
  const ops = [];
  // Top obsidian banner & indigo accent stripe
  ops.push('q');
  ops.push('0.094 0.094 0.106 rg 0 742 612 50 re f');
  ops.push('0.310 0.275 0.898 rg 0 739 612 3 re f');
  ops.push('BT /F2 9.5 Tf 1 1 1 rg 52 764 Td (' + escPdf(courseHeader) + ') Tj ET');
  ops.push('BT /F1 9 Tf 0.80 0.82 0.88 rg 505 764 Td (Page ' + pageNum + ' / ' + totalPages + ') Tj ET');
  ops.push('Q');

  let y = 708;
  // Document & slide/section title
  if (pageSpec.kicker) {
    ops.push('BT /F2 9 Tf 0.310 0.275 0.898 rg 52 ' + y + ' Td (' + escPdf(pageSpec.kicker) + ') Tj ET');
    y -= 20;
  }
  ops.push('BT /F2 17 Tf 0.035 0.035 0.043 rg 52 ' + y + ' Td (' + escPdf(pageSpec.title) + ') Tj ET');
  y -= 10;
  ops.push('q 0.894 0.894 0.906 RG 1 w 52 ' + y + ' m 560 ' + y + ' l S Q');
  y -= 24;

  for (const block of pageSpec.blocks) {
    if (block.type === 'heading') {
      y -= 4;
      ops.push('BT /F2 12 Tf 0.094 0.094 0.106 rg 52 ' + y + ' Td (' + escPdf(block.text) + ') Tj ET');
      y -= 18;
    } else if (block.type === 'para') {
      for (const line of block.lines) {
        ops.push('BT /F1 10.5 Tf 0.247 0.247 0.275 rg 52 ' + y + ' Td (' + escPdf(line) + ') Tj ET');
        y -= 16;
      }
      y -= 6;
    } else if (block.type === 'bullets') {
      for (const itemLines of block.items) {
        itemLines.forEach((line, idx) => {
          const prefix = idx === 0 ? '-  ' : '   ';
          ops.push('BT /F1 10.5 Tf 0.247 0.247 0.275 rg 58 ' + y + ' Td (' + escPdf(prefix + line) + ') Tj ET');
          y -= 16;
        });
      }
      y -= 6;
    } else if (block.type === 'code') {
      const boxH = block.lines.length * 14.5 + 16;
      const boxY = y - boxH + 12;
      ops.push('q 0.961 0.965 0.976 rg 0.86 0.88 0.92 RG 0.8 w 52 ' + boxY + ' 508 ' + boxH + ' re B Q');
      let cy = y - 4;
      for (const line of block.lines) {
        ops.push('BT /F3 9.5 Tf 0.059 0.090 0.165 rg 64 ' + cy + ' Td (' + escPdf(line) + ') Tj ET');
        cy -= 14.5;
      }
      y = boxY - 14;
    } else if (block.type === 'callout') {
      const boxH = block.lines.length * 15.5 + 18;
      const boxY = y - boxH + 12;
      ops.push('q 0.933 0.949 1.000 rg 0.78 0.82 0.99 RG 0.8 w 52 ' + boxY + ' 508 ' + boxH + ' re B Q');
      ops.push('q 0.310 0.275 0.898 rg 52 ' + boxY + ' 3.5 ' + boxH + ' re f Q');
      let cy = y - 5;
      for (const line of block.lines) {
        ops.push('BT /F2 10 Tf 0.192 0.180 0.506 rg 66 ' + cy + ' Td (' + escPdf(line) + ') Tj ET');
        cy -= 15.5;
      }
      y = boxY - 14;
    }
  }

  // Footer
  ops.push('q 0.894 0.894 0.906 RG 0.7 w 52 44 m 560 44 l S Q');
  ops.push('BT /F1 8.5 Tf 0.44 0.44 0.48 rg 52 28 Td (' + escPdf(footer) + ') Tj ET');
  return ops.join('\n');
}

function buildStyledPdf(courseHeader, pages, footer = 'LectureShelf Demo Course  |  Source-grounded CS101 Study Material') {
  const enc = new TextEncoder();
  const objects = new Map();
  objects.set(1, '<< /Type /Catalog /Pages 2 0 R >>');
  objects.set(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  objects.set(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  objects.set(5, '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>');

  const pageEntries = [];
  let nextId = 6;
  for (let i = 0; i < pages.length; i++) {
    pageEntries.push({ pageId: nextId++, contentId: nextId++ });
  }
  const kids = pageEntries.map((p) => `${p.pageId} 0 R`).join(' ');
  objects.set(2, `<< /Type /Pages /Count ${pages.length} /Kids [${kids}] >>`);

  pageEntries.forEach((entry, i) => {
    const streamStr = renderPageOps(pages[i], courseHeader, i + 1, pages.length, footer);
    objects.set(
      entry.pageId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${entry.contentId} 0 R >>`,
    );
    objects.set(entry.contentId, { stream: enc.encode(streamStr) });
  });

  const chunks = [Buffer.from('%PDF-1.4\n', 'latin1')];
  let offset = 9;
  const offsets = new Map();
  const maxId = Math.max(...objects.keys());
  for (const id of [...objects.keys()].sort((a, b) => a - b)) {
    const obj = objects.get(id);
    offsets.set(id, offset);
    if (obj && obj.stream) {
      const head = Buffer.from(`${id} 0 obj\n<< /Length ${obj.stream.length} >>\nstream\n`, 'latin1');
      const body = Buffer.from(obj.stream);
      const tail = Buffer.from('\nendstream\nendobj\n', 'latin1');
      chunks.push(head, body, tail);
      offset += head.length + body.length + tail.length;
    } else {
      const buf = Buffer.from(`${id} 0 obj\n${obj}\nendobj\n`, 'latin1');
      chunks.push(buf);
      offset += buf.length;
    }
  }
  const xrefStart = offset;
  let xref = `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= maxId; id++) {
    xref += `${String(offsets.get(id) ?? 0).padStart(10, '0')} 00000 n \n`;
  }
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${maxId + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(chunks);
}

const DEMO_FILES = [
  {
    fileName: 'Lecture-01-Arrays-Hash-Tables-Big-O.pdf',
    header: 'CS101  |  Lecture 01: Arrays, Hash Tables & Big-O',
    pages: [
      {
        kicker: 'SECTION 1.1  ·  ASYMPTOTIC COMPLEXITY',
        title: 'Big-O Notation & Growth Rates',
        blocks: [
          {
            type: 'para',
            lines: [
              'Big-O notation describes an upper bound on how the running time or memory usage of',
              'an algorithm grows relative to input size n as n approaches infinity.',
            ],
          },
          {
            type: 'callout',
            lines: [
              'Definition: f(n) = O(g(n)) if there exist constants c > 0 and n0 >= 1 such that',
              '0 <= f(n) <= c * g(n) for all n >= n0. Constant factors and lower-order terms are dropped.',
            ],
          },
          {
            type: 'heading',
            text: 'Common Time Complexities (Ordered Fastest to Slowest)',
          },
          {
            type: 'code',
            lines: [
              'Complexity   Name          Typical Operation',
              '----------   -----------   -------------------------------------------',
              'O(1)         Constant      Array index lookup arr[i], hash bucket read',
              'O(log n)     Logarithmic   Binary search on a sorted array of size n',
              'O(n)         Linear        Single pass linear scan, two-pointer sweep',
              'O(n log n)   Linearithmic  Merge sort, heap sort, optimal comparison sort',
              'O(n^2)       Quadratic     Nested loops comparing all pairs (i, j)',
            ],
          },
          {
            type: 'para',
            lines: [
              'Example: 3n^2 + 12n + 50 simplifies to O(n^2) because n^2 dominates as n grows large.',
            ],
          },
        ],
      },
      {
        kicker: 'SECTION 1.2  ·  CONTIGUOUS MEMORY',
        title: 'Static Arrays vs Dynamic Arrays',
        blocks: [
          {
            type: 'para',
            lines: [
              'A static array stores elements contiguously in memory, so random access at index i',
              'takes O(1) time via base_address + i * element_size.',
            ],
          },
          {
            type: 'heading',
            text: 'Dynamic Array Resizing & Amortized Cost',
          },
          {
            type: 'bullets',
            items: [
              ['Inserting or deleting at the middle (index 0..k) shifts subsequent items, costing O(n).'],
              ['Dynamic arrays double capacity (2x) when full, copying n items in an O(n) resize step.'],
              ['Because resizing happens exponentially rarely, appending to the end costs O(1) amortized time.'],
              ['Warning: Growing by a fixed constant (+10 slots) causes O(n^2) total cost over n appends!'],
            ],
          },
          {
            type: 'code',
            lines: [
              'append(x):',
              '  if size == capacity:',
              '    allocate new_buffer of size (2 * capacity)   // O(n) copy once every n pushes',
              '  buffer[size] = x                               // O(1) typical fast path',
              '  size += 1',
            ],
          },
        ],
      },
      {
        kicker: 'SECTION 1.3  ·  HASHING & COLLISIONS',
        title: 'Hash Tables & Load Factor',
        blocks: [
          {
            type: 'para',
            lines: [
              'A hash table maps each key k to a bucket index h(k) mod m inside an array of size m.',
              'When two distinct keys map to the same bucket index, a hash collision occurs.',
            ],
          },
          {
            type: 'callout',
            lines: [
              'Load Factor: alpha = n / m, where n is the number of stored keys and m is bucket count.',
              'Hash tables typically rehash into a 2x larger array when alpha exceeds 0.75.',
            ],
          },
          {
            type: 'heading',
            text: 'Two Core Collision Resolution Strategies',
          },
          {
            type: 'bullets',
            items: [
              ['Separate Chaining: Each bucket holds a linked list or small dynamic array of entries.'],
              ['Open Addressing (Linear Probing): Probe (h(k) + i) mod m until an empty slot is found.'],
              ['With a uniform hash function and bounded load factor alpha <= 0.75, average lookup,'],
              ['insertion, and deletion all run in O(1) expected time.'],
            ],
          },
        ],
      },
      {
        kicker: 'SECTION 1.4  ·  PITFALLS & TRADE-OFFS',
        title: 'Worst-Case O(n) Collisions & Rehashing',
        blocks: [
          {
            type: 'para',
            lines: [
              'Even though average hash table lookup is O(1), worst-case lookup degrades to O(n)',
              'when a poor hash function or adversarial keys place every key in the same bucket.',
            ],
          },
          {
            type: 'heading',
            text: 'Primary Clustering vs Order Preservation',
          },
          {
            type: 'bullets',
            items: [
              ['Linear probing suffers from primary clustering: long contiguous runs of occupied slots grow faster.'],
              ['Deleting from an open-addressed table requires marking a slot as DELETED (tombstone),'],
              ['otherwise searches for keys further down the probe sequence would stop prematurely.'],
              ['Standard hash tables do NOT maintain sorted order; range queries or min/max require a tree.'],
            ],
          },
        ],
      },
    ],
  },
  {
    fileName: 'Lab-01-Hashing-Two-Sum-Practice.pdf',
    header: 'CS101  |  Lab 01: Hashing & Two-Sum Practice',
    pages: [
      {
        kicker: 'LAB EXERCISE 1  ·  FROM O(n^2) TO O(n)',
        title: 'Optimizing Two-Sum Using a Hash Map',
        blocks: [
          {
            type: 'para',
            lines: [
              'Problem: Given an integer array nums and an integer target, return the two distinct',
              'indices (i, j) such that nums[i] + nums[j] == target.',
            ],
          },
          {
            type: 'bullets',
            items: [
              ['Brute Force: Check all pairs (i < j). Time complexity is O(n^2), extra space is O(1).'],
              ['Hash Map Pass: For each x = nums[i], look up complement = target - x in seen map.'],
              ['Always check if complement is already in seen BEFORE inserting nums[i], so the same'],
              ['element is never paired with itself (e.g. target = 6 when nums[i] = 3).'],
            ],
          },
          {
            type: 'code',
            lines: [
              'def two_sum(nums, target):',
              '    seen = {}                       # maps value -> index',
              '    for i, x in enumerate(nums):',
              '        comp = target - x',
              '        if comp in seen:            # O(1) average hash lookup',
              '            return [seen[comp], i]',
              '        seen[x] = i',
              '    # Time: O(n) average | Space: O(n) for the hash map',
            ],
          },
        ],
      },
      {
        kicker: 'LAB EXERCISE 2  ·  COLLISION TRACE',
        title: 'Tracing Linear Probing & Tombstones',
        blocks: [
          {
            type: 'para',
            lines: [
              'Suppose a hash table of size m = 10 uses open addressing with linear probing and',
              'hash function h(k) = k mod 10. Trace inserting keys 12, 22, 32, and 42 in order:',
            ],
          },
          {
            type: 'code',
            lines: [
              'Key   h(k) = k mod 10   Probe Sequence       Final Slot',
              '---   ---------------   ------------------   ----------',
              '12    2                 [2]                  Slot 2',
              '22    2                 [2 (full) -> 3]      Slot 3',
              '32    2                 [2, 3 (full) -> 4]   Slot 4',
              '42    2                 [2, 3, 4 -> 5]       Slot 5',
            ],
          },
          {
            type: 'callout',
            lines: [
              'Checkpoint Question: If key 22 is removed from Slot 3 without leaving a tombstone,',
              'searching for key 42 stops at empty Slot 3 and falsely reports 42 as missing!',
            ],
          },
          {
            type: 'para',
            lines: [
              'Wait until load factor reaches 0.75 (8 keys in size 10), then double table capacity to m = 20.',
            ],
          },
        ],
      },
    ],
  },
  {
    fileName: 'Lecture-02-Binary-Search-Recursion.pdf',
    header: 'CS101  |  Lecture 02: Binary Search & Recursion',
    pages: [
      {
        kicker: 'SECTION 2.1  ·  DIVIDE & CONQUER',
        title: 'Binary Search Preconditions & Midpoint',
        blocks: [
          {
            type: 'para',
            lines: [
              'Binary search finds a target inside a sorted random-access array by halving the search',
              'interval at each step. If the input array is NOT sorted, discarding half fails silently.',
            ],
          },
          {
            type: 'callout',
            lines: [
              'Overflow-Safe Midpoint Formula: mid = low + (high - low) // 2.',
              'Computing (low + high) // 2 directly can cause 32-bit integer overflow for large indices.',
            ],
          },
          {
            type: 'code',
            lines: [
              'def binary_search(nums, target):',
              '    low, high = 0, len(nums) - 1       # closed search interval [low, high]',
              '    while low <= high:                 # loop stops when interval is empty',
              '        mid = low + (high - low) // 2',
              '        if nums[mid] == target: return mid',
              '        if nums[mid] < target:  low = mid + 1',
              '        else:                   high = mid - 1',
              '    return -1',
            ],
          },
        ],
      },
      {
        kicker: 'SECTION 2.2  ·  COMPLEXITY & BOUNDARIES',
        title: 'Logarithmic Recurrence & Loop Termination',
        blocks: [
          {
            type: 'para',
            lines: [
              'Each comparison reduces the candidate range from n elements to at most n/2 elements:',
              'the recurrence T(n) = T(n/2) + O(1) solves to O(log n) worst-case time.',
            ],
          },
          {
            type: 'bullets',
            items: [
              ['After k iterations, the remaining interval length is at most n / (2^k).'],
              ['In closed interval [low, high], the loop condition MUST be low <= high, not low < high.'],
              ['Updating low = mid + 1 and high = mid - 1 guarantees progress and prevents infinite loops'],
              ['when low and high are adjacent (e.g. a 2-element subarray).'],
            ],
          },
          {
            type: 'para',
            lines: [
              'Wait-free invariant: Any index outside [low, high] has already been ruled out as a match.',
            ],
          },
        ],
      },
      {
        kicker: 'SECTION 2.3  ·  CALL STACK vs ITERATION',
        title: 'Recursion Base Cases & Stack Space',
        blocks: [
          {
            type: 'para',
            lines: [
              'Every recursive function requires two parts: a terminating base case and a recursive case',
              'that strictly reduces the problem toward the base case.',
            ],
          },
          {
            type: 'heading',
            text: 'Recursive vs Iterative Space Complexity',
          },
          {
            type: 'bullets',
            items: [
              ['Missing or unreachable base case causes infinite recursion and a stack overflow error.'],
              ['Recursive binary search pushes one stack frame per call, using O(log n) auxiliary stack space.'],
              ['Iterative binary search overwrites only low, high, and mid variables, using O(1) space.'],
              ['Tree traversal (DFS) naturally uses O(h) recursion depth, where h is tree height.'],
            ],
          },
        ],
      },
    ],
  },
];

const LOGIC_FOOTER = 'LectureShelf open-course sample  |  Adapted from forall x: Calgary  |  CC BY 4.0';
const LOGIC_CREDIT = {type:'para',lines:[
  'Adapted from forall x: Calgary by Aaron Thomas-Bolduc and Richard Zach, based on work',
  'by Tim Button and P. D. Magnus. This edition uses new examples and a shortened layout.',
  'Source: https://forallx.openlogicproject.org/  |  License: https://creativecommons.org/licenses/by/4.0/',
]};
DEMO_FILES.push(
  {
    fileName:'Logic-Lecture-01-Propositions-and-Truth-Tables.pdf',
    header:'LOGIC101  |  Lecture 01: Propositions and Truth Tables',
    footer:LOGIC_FOOTER,
    pages:[
      {kicker:'LECTURE 01',title:'Propositions and connectives',blocks:[
        {type:'para',lines:['A proposition makes a claim that can be assigned true or false. A request such as',
          '"Open the window" does not make a claim. Let P mean "The sensor is active" and Q',
          'mean "The logger has power". A valuation assigns a truth value to each letter.']},
        {type:'heading',text:'Negation, conjunction and inclusive disjunction'},
        {type:'bullets',items:[['NOT P reverses the truth value of P.'],['P AND Q requires both propositions to hold.'],
          ['P OR Q is inclusive: either proposition can hold, including the case where both hold.']]},
        {type:'code',lines:['P  Q  |  NOT P  P AND Q  P OR Q','T  T  |    F       T        T','T  F  |    F       F        T','F  T  |    T       F        T','F  F  |    T       F        F']},
        {type:'callout',lines:['When a formula has n distinct proposition letters, list 2^n rows in a complete table.']},
      ]},
      {kicker:'LECTURE 01',title:'Conditionals and their counterexamples',blocks:[
        {type:'para',lines:['In a material conditional P -> Q, P is the antecedent and Q is the consequent.',
          'P -> Q is false only when P is true and Q is false. This row gives a way to disprove',
          'a conditional without explaining why its antecedent or consequent has that value.']},
        {type:'code',lines:['P  Q  |  P -> Q  Q -> P  NOT Q -> NOT P','T  T  |     T       T           T','T  F  |     F       T           F','F  T  |     T       F           T','F  F  |     T       T           T']},
        {type:'heading',text:'Converse and contrapositive'},
        {type:'para',lines:['The converse Q -> P swaps the two propositions. The second and third rows show',
          'that this can change the truth value. The contrapositive NOT Q -> NOT P swaps',
          'and negates them. It has the same result as P -> Q on every row.']},
        {type:'callout',lines:['Two formulas are logically equivalent when their truth values match on every valuation.']},
        {type:'heading',text:'Open textbook source'},LOGIC_CREDIT,
      ]},
    ],
  },
  {
    fileName:'Logic-Lab-01-Arguments-and-Counterexamples.pdf',
    header:'LOGIC101  |  Lab 01: Arguments and Counterexamples',
    footer:LOGIC_FOOTER,
    pages:[
      {kicker:'LAB 01',title:'Test an argument using a valuation',blocks:[
        {type:'para',lines:['An argument is valid when no valuation makes every premise true and its conclusion',
          'false. One such valuation is a counterexample and establishes invalidity. Rows with',
          'a false premise do not decide whether an argument is valid.']},
        {type:'heading',text:'Worked case: a monitoring app'},
        {type:'para',lines:['Let N mean "The network is online" and S mean "The status screen is green".',
          'Test: N -> S; S; therefore N. Set N to false and S to true. In this valuation',
          'the conditional and S are true, yet N is false. The argument is invalid.']},
        {type:'callout',lines:['This error is called affirming the consequent. A green screen alone does not force N.']},
        {type:'heading',text:'Practice before opening page 2'},
        {type:'bullets',items:[['Test N -> S; N; therefore S. Can the premises be true while S is false?'],
          ['Test N -> S; NOT N; therefore NOT S. Find a valuation if one exists.'],
          ['Try one complete two-letter truth table to check both arguments.']]},
      ]},
      {kicker:'LAB 01',title:'Check the reasoning and apply it',blocks:[
        {type:'heading',text:'Practice check'},
        {type:'para',lines:['N -> S and N entail S. If N is true, the only way to keep N -> S true is to make',
          'S true. This reasoning is called modus ponens.']},
        {type:'para',lines:['N -> S and NOT N do not entail NOT S. Set N false and S true. This makes both',
          'premises true and the proposed conclusion false.']},
        {type:'heading',text:'Transfer to another situation'},
        {type:'para',lines:['Let U mean "The update completed" and R mean "The report was sent". Compare',
          'U -> R with R -> U. Try U false and R true, then explain what the valuation',
          'shows about the direction of each conditional.']},
        {type:'callout',lines:['When checking an argument, distinguish the conclusion from the truth of its premises.']},
        {type:'heading',text:'Open textbook source'},LOGIC_CREDIT,
      ]},
    ],
  },
);

fs.mkdirSync(outDir, { recursive: true });
for (const doc of DEMO_FILES) {
  const bytes = buildStyledPdf(doc.header, doc.pages, doc.footer);
  const target = path.join(outDir, doc.fileName);
  fs.writeFileSync(target, bytes);
  console.log(`wrote ${path.relative(root, target)} (${bytes.length} bytes, ${doc.pages.length} pages)`);
}
