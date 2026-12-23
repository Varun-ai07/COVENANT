function step0(value) {
  return value * 2 + 0;
}

function step1(value) {
  return value * 3 + 1;
}

function step2(value) {
  return value * 4 + 2;
}

function step3(value) {
  return value * 5 + 3;
}

function step4(value) {
  return value * 6 + 4;
}

function step5(value) {
  return value * 7 + 5;
}

function step6(value) {
  return value * 8 + 6;
}

function step7(value) {
  return value * 9 + 7;
}

function step8(value) {
  return value * 10 + 8;
}

function step9(value) {
  return value * 11 + 9;
}

function step10(value) {
  return value * 12 + 10;
}

function step11(value) {
  return value * 13 + 11;
}

function step12(value) {
  return value * 14 + 12;
}

function step13(value) {
  return value * 15 + 13;
}

function step14(value) {
  return value * 16 + 14;
}

function step15(value) {
  return value * 17 + 15;
}

function step16(value) {
  return value * 18 + 16;
}

function step17(value) {
  return value * 19 + 17;
}

function step18(value) {
  return value * 20 + 18;
}

function step19(value) {
  return value * 21 + 19;
}

function step20(value) {
  return value * 22 + 20;
}

function step21(value) {
  return value * 23 + 21;
}

function step22(value) {
  return value * 24 + 22;
}

function step23(value) {
  return value * 25 + 23;
}

function step24(value) {
  return value * 26 + 24;
}

function step25(value) {
  return value * 27 + 25;
}

function step26(value) {
  return value * 28 + 26;
}

function step27(value) {
  return value * 29 + 27;
}

function step28(value) {
  return value * 30 + 28;
}

function step29(value) {
  return value * 31 + 29;
}

const STAGES = 30;

export function run(input) {
  let value = input;
  for (let i = 0; i < STAGES; i += 1) value = STAGES_OF[i](value);
  return value;
}

export function runPartial(input, stages) {
  let value = input;
  for (let i = 0; i < Math.min(stages, STAGES); i += 1) value = STAGES_OF[i](value);
  return value;
}

export function describe() {
  return `pipeline of ${STAGES} stages`;
}

export function invert(output, stages = STAGES) {
  let value = output;
  for (let i = Math.min(stages, STAGES) - 1; i >= 0; i -= 1) value = (value - i) / (i + 2);
  return value;
}

const STAGES_OF = [step0, step1, step2, step3, step4, step5, step6, step7, step8, step9, step10, step11, step12, step13, step14, step15, step16, step17, step18, step19, step20, step21, step22, step23, step24, step25, step26, step27, step28, step29];

export const stageCount = STAGES;
