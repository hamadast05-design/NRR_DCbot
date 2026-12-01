const { EmbedBuilder } = require('discord.js');
const englishWords = require('a-set-of-english-words');

const WORDS = new Set(
  [...englishWords]
    .map(word => String(word).trim().toLowerCase())
    .filter(word => /^[a-z]{3,}$/.test(word))
);

const games = new Map();
const ROUND_TIMEOUT_MS = 30_000;
const NORMAL_COOLDOWN_MS = 5_000;
const MILESTONE_COOLDOWN_MS = 10_000;
const VOWELS = 'aeiou';
const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const QUESTION_WEIGHTS = {
  starts: 1,
  ends: 1,
  starts_and_ends: 1,
  rhymes: 1,
  same_ends: 0.12,
  length: 1,
  contains_three: 1,
  contains_letter: 1,
  double_letter: 1,
  exact_count: 0.8,
  second_letter: 0.8,
  excludes_letter: 0.8,
  contains_both: 0.8,
  vowel_variety: 0.7
};

function randomItem(items) { return items[Math.floor(Math.random() * items.length)]; }
function groupBy(items, keyFn) {
  const groups = new Map();
  for (const item of items) {
    const key = keyFn(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}
function playableGroups(groups, predicate = () => true) {
  return [...groups].filter(([key, words]) => predicate(key, words) && words.length >= 2);
}

const WORD_LIST = [...WORDS];
const BY_FIRST = groupBy(WORD_LIST, word => word[0]);
const BY_LAST = groupBy(WORD_LIST, word => word.at(-1));
const BY_SECOND = groupBy(WORD_LIST.filter(word => word.length >= 2), word => word[1]);
const BY_LENGTH = groupBy(WORD_LIST, word => word.length);
const SAME_ENDS = WORD_LIST.filter(word => word.length >= 3 && word[0] === word.at(-1));
const RHYME_GROUPS = [
  ['cat','bat','hat','mat','rat','sat','flat','chat','that'],
  ['dog','log','fog','hog','frog','jog','bog'],
  ['night','light','bright','flight','sight','might','right','tight'],
  ['cake','bake','lake','make','take','snake','wake'],
  ['rain','train','brain','chain','plain','grain'],
  ['star','car','far','bar','jar','scar'],
  ['day','play','stay','way','say','may','gray'],
  ['book','look','cook','took','shook'],
  ['bell','tell','well','shell','spell','smell'],
  ['tree','free','see','bee','key','knee','three'],
  ['moon','soon','noon','spoon'],
  ['red','bed','head','said','fed','led'],
  ['time','rhyme','climb','prime','slime'],
  ['ring','sing','king','bring','thing','wing'],
  ['fox','box','rocks','socks'],
  ['gold','cold','bold','told','hold','sold'],
  ['sound','round','found','ground','bound'],
  ['more','door','floor','shore','store'],
  ['phone','stone','tone','alone'],
  ['fine','line','mine','pine','shine'],
  ['face','place','race','space','trace'],
  ['game','name','same','flame','frame'],
  ['air','care','fair','hair','pair','share'],
  ['fire','wire','tire','hire'],
  ['black','back','track','stack','pack','crack'],
  ['blue','true','clue','glue','flew','grew']
].map(group => group.filter(word => WORDS.has(word))).filter(group => group.length >= 3);

const SEQUENCE_GROUPS = new Map();
const DOUBLE_GROUPS = new Map();
const EXACT_COUNT_GROUPS = new Map();
const CONTAINS_BOTH_GROUPS = new Map();
for (const word of WORD_LIST) {
  const sequences = new Set();
  for (let i = 0; i <= word.length - 3; i++) sequences.add(word.slice(i, i + 3));
  for (const sequence of sequences) {
    if (!SEQUENCE_GROUPS.has(sequence)) SEQUENCE_GROUPS.set(sequence, []);
    SEQUENCE_GROUPS.get(sequence).push(word);
  }

  const doubles = new Set(word.match(/([a-z])\\1/g) || []);
  for (const pair of doubles) {
    if (!DOUBLE_GROUPS.has(pair)) DOUBLE_GROUPS.set(pair, []);
    DOUBLE_GROUPS.get(pair).push(word);
  }

  for (const letter of new Set(word)) {
    const count = [...word].filter(char => char === letter).length;
    const key = letter + ':' + count;
    if (!EXACT_COUNT_GROUPS.has(key)) EXACT_COUNT_GROUPS.set(key, []);
    EXACT_COUNT_GROUPS.get(key).push(word);
  }

  const uniqueLetters = [...new Set(word)];
  for (let i = 0; i < uniqueLetters.length; i++) {
    for (let j = i + 1; j < uniqueLetters.length; j++) {
      const pair = [uniqueLetters[i], uniqueLetters[j]].sort().join('');
      if (!CONTAINS_BOTH_GROUPS.has(pair)) CONTAINS_BOTH_GROUPS.set(pair, []);
      CONTAINS_BOTH_GROUPS.get(pair).push(word);
    }
  }
}
const BY_CONTAINS_LETTER = groupBy(WORD_LIST, word => [...new Set(word)].join(''));
const CONTAINS_LETTER_GROUPS = LETTERS.split('').map(letter => [
  letter, WORD_LIST.filter(word => word.includes(letter))
]).filter(([, words]) => words.length >= 2);
const EXCLUDES_LETTER_GROUPS = LETTERS.split('').map(letter => [
  letter, WORD_LIST.filter(word => !word.includes(letter))
]).filter(([, words]) => words.length >= 2);
const PLAYABLE_FIRST = playableGroups(BY_FIRST);
const PLAYABLE_LAST = playableGroups(BY_LAST);
const PLAYABLE_PAIRS = playableGroups(groupBy(WORD_LIST, word => word[0] + ':' + word.at(-1)));
const PLAYABLE_LENGTHS = playableGroups(BY_LENGTH, length => length >= 3 && length <= 15);
const PLAYABLE_SEQUENCES = playableGroups(SEQUENCE_GROUPS);
const PLAYABLE_DOUBLES = playableGroups(DOUBLE_GROUPS);
const PLAYABLE_EXACT_COUNTS = playableGroups(EXACT_COUNT_GROUPS, key => Number(key.split(':')[1]) >= 2);
const PLAYABLE_LETTER_PAIRS = playableGroups(CONTAINS_BOTH_GROUPS);
const PLAYABLE_SECOND = playableGroups(BY_SECOND);
const PLAYABLE_VOWEL_WORDS = WORD_LIST.filter(word => new Set([...word].filter(letter => VOWELS.includes(letter))).size >= 3);

function chooseWeightedType(previousType) {
  const available = Object.entries(QUESTION_WEIGHTS).filter(([type]) => type !== previousType);
  const total = available.reduce((sum, [, weight]) => sum + weight, 0);
  let roll = Math.random() * total;
  for (const [type, weight] of available) {
    roll -= weight;
    if (roll <= 0) return type;
  }
  return available.at(-1)[0];
}

function buildRound(previousType) {
  const types = Object.keys(QUESTION_WEIGHTS).filter(type => type !== previousType);
  for (let attempt = 0; attempt < 40; attempt++) {
    const type = attempt === 0 ? chooseWeightedType(previousType) : randomItem(types);
    let candidates = [], sample = '', prompt = '', data = {};

    if (type === 'starts' && PLAYABLE_FIRST.length) {
      const [letter, words] = randomItem(PLAYABLE_FIRST);
      candidates = words; sample = randomItem(words); data = { letter };
      prompt = 'Type a valid word that **starts with the letter ' + letter.toUpperCase() + '**.';
    } else if (type === 'ends' && PLAYABLE_LAST.length) {
      const [letter, words] = randomItem(PLAYABLE_LAST);
      candidates = words; sample = randomItem(words); data = { letter };
      prompt = 'Type a valid word that **ends with the letter ' + letter.toUpperCase() + '**.';
    } else if (type === 'starts_and_ends' && PLAYABLE_PAIRS.length) {
      const [pair, words] = randomItem(PLAYABLE_PAIRS);
      const [first, last] = pair.split(':');
      candidates = words; sample = randomItem(words); data = { first, last };
      prompt = 'Type a word that **starts with ' + first.toUpperCase() + ' and ends with ' + last.toUpperCase() + '**.';
    } else if (type === 'rhymes' && RHYME_GROUPS.length) {
      const words = randomItem(RHYME_GROUPS);
      sample = randomItem(words); candidates = words.filter(word => word !== sample);
      data = { words, sample };
      prompt = 'Type a word that **rhymes with ' + sample.toUpperCase() + '**.';
    } else if (type === 'same_ends' && SAME_ENDS.length >= 2) {
      candidates = SAME_ENDS; sample = randomItem(candidates);
      prompt = 'Type a word that **starts and ends with the same letter**.';
    } else if (type === 'length' && PLAYABLE_LENGTHS.length) {
      const [length, words] = randomItem(PLAYABLE_LENGTHS);
      candidates = words; sample = randomItem(words); data = { length };
      prompt = 'Type a valid word with **exactly ' + length + ' letters**.';
    } else if (type === 'contains_three' && PLAYABLE_SEQUENCES.length) {
      const [sequence, words] = randomItem(PLAYABLE_SEQUENCES);
      candidates = words; sample = randomItem(words); data = { sequence };
      prompt = 'Type a word that includes the three letters **' + sequence.toUpperCase() + '**.';
    } else if (type === 'contains_letter' && CONTAINS_LETTER_GROUPS.length) {
      const [letter, words] = randomItem(CONTAINS_LETTER_GROUPS);
      candidates = words; sample = randomItem(words); data = { letter };
      prompt = 'Type a word that includes the letter **' + letter.toUpperCase() + '**.';
    } else if (type === 'double_letter' && PLAYABLE_DOUBLES.length) {
      const [pair, words] = randomItem(PLAYABLE_DOUBLES);
      candidates = words; sample = randomItem(words); data = { pair };
      prompt = 'Type a valid word that **contains a double ' + pair[0].toUpperCase() + '**.';
    } else if (type === 'exact_count' && PLAYABLE_EXACT_COUNTS.length) {
      const [key, words] = randomItem(PLAYABLE_EXACT_COUNTS);
      const [letter, count] = key.split(':');
      candidates = words; sample = randomItem(words); data = { letter, count: Number(count) };
      prompt = 'Type a word containing **exactly ' + count + ' ' + letter.toUpperCase() + (count === '1' ? '' : 's') + '**.';
    } else if (type === 'second_letter' && PLAYABLE_SECOND.length) {
      const [letter, words] = randomItem(PLAYABLE_SECOND);
      candidates = words; sample = randomItem(words); data = { letter };
      prompt = 'Type a word with **' + letter.toUpperCase() + ' as its second letter**.';
    } else if (type === 'excludes_letter' && EXCLUDES_LETTER_GROUPS.length) {
      const [letter, words] = randomItem(EXCLUDES_LETTER_GROUPS);
      candidates = words; sample = randomItem(words); data = { letter };
      prompt = 'Type a word that **does not contain the letter ' + letter.toUpperCase() + '**.';
    } else if (type === 'contains_both' && PLAYABLE_LETTER_PAIRS.length) {
      const [pair, words] = randomItem(PLAYABLE_LETTER_PAIRS);
      candidates = words; sample = randomItem(words); data = { letters: pair.split('') };
      prompt = 'Type a word that contains **both ' + pair[0].toUpperCase() + ' and ' + pair[1].toUpperCase() + '**.';
    } else if (type === 'vowel_variety' && PLAYABLE_VOWEL_WORDS.length >= 2) {
      candidates = PLAYABLE_VOWEL_WORDS; sample = randomItem(candidates);
      prompt = 'Type a word containing **at least 3 different vowels**.';
    }

    if (candidates.length >= 2) return { type, prompt, sample, data };
  }
  throw new Error('WordKill could not generate a playable question from its dictionary.');
}

function matchesRound(word, round) {
  if (!WORDS.has(word)) return false;
  switch (round.type) {
    case 'starts': return word.startsWith(round.data.letter);
    case 'ends': return word.endsWith(round.data.letter);
    case 'starts_and_ends': return word.startsWith(round.data.first) && word.endsWith(round.data.last);
    case 'rhymes': return word !== round.data.sample && round.data.words.includes(word);
    case 'same_ends': return word.length >= 3 && word[0] === word.at(-1);
    case 'length': return word.length === round.data.length;
    case 'contains_three': return word.includes(round.data.sequence);
    case 'contains_letter': return word.includes(round.data.letter);
    case 'double_letter': return word.includes(round.data.pair);
    case 'exact_count': return [...word].filter(letter => letter === round.data.letter).length === round.data.count;
    case 'second_letter': return word[1] === round.data.letter;
    case 'excludes_letter': return !word.includes(round.data.letter);
    case 'contains_both': return round.data.letters.every(letter => word.includes(letter));
    case 'vowel_variety': return new Set([...word].filter(letter => VOWELS.includes(letter))).size >= 3;
    default: return false;
  }
}

function clearTimers(game) {
  if (game.timeout) clearTimeout(game.timeout);
  if (game.cooldown) clearTimeout(game.cooldown);
  game.timeout = null; game.cooldown = null;
}
function endGame(channelId) {
  const game = games.get(channelId);
  if (!game) return false;
  game.active = false; clearTimers(game); games.delete(channelId); return true;
}
function getGame(channelId) { const game = games.get(channelId); return game && game.active ? game : null; }
function isValidWord(content) {
  const word = String(content || '').trim().toLowerCase();
  return /^[a-z]+$/.test(word) && WORDS.has(word);
}
function questionEmbed(game) {
  return new EmbedBuilder().setDescription('☕ ' + game.current_prompt).setColor(0x5865f2)
    .setFooter({ text: 'Round ' + (game.question_counter + 1) + ' • ' + game.current_type.replaceAll('_', ' ') });
}
function leaderboardEmbed(game) {
  const ranked = [...game.points.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const lines = ranked.length
    ? ranked.map(([userId, points], index) => {
        const medal = index === 0 ? '🥇' : index === 1 ? '🥈' : index === 2 ? '🥉' : (index + 1) + '.';
        return medal + ' <@' + userId + '> — **' + points + ' ' + (points === 1 ? 'point' : 'points') + '**';
      }).join('\n')
    : 'No points yet.';
  return new EmbedBuilder().setTitle('🏆 WordKill Leaderboard').setDescription(lines).setColor(0xf1c40f)
    .setFooter({ text: 'After Round ' + game.question_counter });
}
function createGame(channelId) {
  const game = { active:true, current_type:'', current_prompt:'', current_sample:'', current_round:null,
    question_counter:0, points:new Map(), unansweredStreak:0, timeout:null, cooldown:null, previousType:null };
  games.set(channelId, game); return game;
}
async function sendQuestion(channel, game) {
  if (!game.active || games.get(channel.id) !== game) return;
  const round = buildRound(game.previousType);
  game.current_round = round; game.current_type = round.type; game.current_prompt = round.prompt;
  game.current_sample = round.sample; game.previousType = round.type;
  await channel.send({ embeds:[questionEmbed(game)] });
  if (game.timeout) clearTimeout(game.timeout);
  game.timeout = setTimeout(async () => {
    if (!game.active || games.get(channel.id) !== game) return;
    game.timeout = null;
    const answer = game.current_sample; game.current_round = null; game.current_prompt = '';
    await channel.send('⏰ Time\'s up! One valid answer was **' + answer + '**.').catch(() => {});
    game.unansweredStreak++;
    if (game.unansweredStreak >= 3) {
      endGame(channel.id);
      await channel.send('🛑 WordKill ended because nobody answered three rounds in a row. The automatic game invitation cooldown is now active.').catch(() => {});
      return;
    }
    game.cooldown = setTimeout(() => { game.cooldown = null; sendQuestion(channel, game).catch(error => console.error('WordKill next round error:', error)); }, NORMAL_COOLDOWN_MS);
  }, ROUND_TIMEOUT_MS);
}
async function start(channel) {
  if (!channel?.isTextBased()) return { ok:false, message:'❌ WordKill can only be started in a text channel.' };
  if (getGame(channel.id)) return { ok:false, message:'❌ A WordKill game is already active in this channel.' };
  const game = createGame(channel.id);
  try {
    await channel.send('☕ **WordKill has started!** Each round gives you a different word challenge. Be the first to type a valid answer.');
    await sendQuestion(channel, game); return { ok:true };
  } catch (error) { endGame(channel.id); throw error; }
}
async function stop(channel) {
  if (!getGame(channel.id)) return false;
  endGame(channel.id); await channel.send('🛑 **WordKill has ended.**').catch(() => {}); return true;
}
async function onMessage(message) {
  if (!message.guild || message.author.bot || message.webhookId) return;
  const game = getGame(message.channel.id);
  if (!game) return;
  if (message.content.trim().toLowerCase() === '!skipw') {
    if (!game.current_round || game.cooldown) { await message.reply('⏳ There is no active WordKill round to skip right now.').catch(() => {}); return; }
    if (game.timeout) clearTimeout(game.timeout);
    game.timeout = null;
    const answer = game.current_sample; game.current_round = null; game.current_prompt = '';
    await message.channel.send('⏭️ WordKill skipped. One valid answer was **' + answer + '**. No points awarded.');
    game.cooldown = setTimeout(() => { game.cooldown = null; sendQuestion(message.channel, game).catch(error => console.error('WordKill skipped round error:', error)); }, NORMAL_COOLDOWN_MS);
    return;
  }
  const guess = message.content.trim().toLowerCase();
  if (!isValidWord(guess) || !game.current_round || game.cooldown || !matchesRound(guess, game.current_round)) return;
  if (game.timeout) clearTimeout(game.timeout);
  game.timeout = null; game.current_round = null; game.current_prompt = ''; game.unansweredStreak = 0;
  const userId = message.author.id;
  game.points.set(userId, (game.points.get(userId) || 0) + 1); game.question_counter++;
  await message.channel.send({ content:'✅ <@' + userId + '> found a valid word!', allowedMentions:{parse:[],users:[userId]} });
  const milestone = game.question_counter % 5 === 0;
  if (milestone) await message.channel.send({ embeds:[leaderboardEmbed(game)] });
  const cooldown = milestone ? MILESTONE_COOLDOWN_MS : NORMAL_COOLDOWN_MS;
  game.cooldown = setTimeout(() => { game.cooldown = null; sendQuestion(message.channel, game).catch(error => console.error('WordKill next round error:', error)); }, cooldown);
}
async function startCommand(message) {
  try { const result = await start(message.channel); if (!result.ok) await message.reply(result.message); }
  catch (error) { console.error('WordKill start error:', error); await message.reply('❌ I could not start WordKill right now.').catch(() => {}); }
}
async function endCommand(message) {
  try { const stopped = await stop(message.channel); if (!stopped) await message.reply('❌ There is no active WordKill game in this channel.'); }
  catch (error) { console.error('WordKill end error:', error); await message.reply('❌ I could not end WordKill cleanly.').catch(() => {}); }
}
module.exports = { start, stop, startCommand, endCommand, onMessage, getGame, matchesRound, buildRound };
