const { randomBytes, scryptSync } = require('node:crypto');
const readline = require('node:readline');

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error('Ejecuta este comando en una terminal interactiva.');
  process.exit(1);
}

readline.emitKeypressEvents(process.stdin);
process.stdin.setRawMode(true);
process.stdin.resume();

let code = '';
let confirmation = '';
let confirming = false;
process.stdout.write('Código alfanumérico (8-128 caracteres, no se mostrará): ');

function finish(message, exitCode) {
  process.stdin.setRawMode(false);
  process.stdin.pause();
  process.stdout.write('\n');
  (exitCode ? console.error : console.log)(message);
  process.exitCode = exitCode;
}

process.stdin.on('keypress', (character, key) => {
  if (key?.ctrl && key.name === 'c') {
    finish('Cancelado.', 1);
    return;
  }
  if (key?.name === 'return' || key?.name === 'enter') {
    if (!confirming) {
      if (!/^[A-Za-z0-9]{8,128}$/.test(code)) {
        finish('El código debe contener entre 8 y 128 caracteres alfanuméricos ASCII.', 1);
        return;
      }
      confirming = true;
      process.stdout.write('\nConfirma el código: ');
      return;
    }
    if (code !== confirmation) {
      finish('Los códigos no coinciden.', 1);
      return;
    }
    const salt = randomBytes(16);
    const hash = scryptSync(code, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
    finish(`ADMIN_ACCESS_CODE_HASH=scrypt$32768$8$3$${salt.toString('hex')}$${hash.toString('hex')}`, 0);
    return;
  }
  if (key?.name === 'backspace') {
    if (confirming) confirmation = confirmation.slice(0, -1);
    else code = code.slice(0, -1);
  } else if (character && /^[A-Za-z0-9]+$/.test(character)) {
    if (confirming) confirmation += character;
    else code += character;
  } else {
    finish('El código solo admite caracteres alfanuméricos ASCII.', 1);
  }
});
