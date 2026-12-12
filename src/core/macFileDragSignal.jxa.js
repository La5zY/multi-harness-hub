// 在 macOS 上识别新开始的文件拖动与松手
"use strict";

// 拖放板在松手后仍保留上次的文件类型。只处理新版本，长拖时每半秒延长投递区寿命。
function createDragSignal(initialRevision, emit) {
  let revision = initialRevision;
  let held = false;
  let lastPulse = 0;
  let probeUntil = 0;
  return (current, containsFile, primaryPressed, now) => {
    if (revision !== current) {
      revision = current;
      // AppKit 可能先清空拖放板再在同一版本发布文件类型。只在新版本的前六次采样内复查。
      probeUntil = now + 240;
    }
    if (now < probeUntil) {
      if (containsFile()) {
        probeUntil = 0;
        emit("files");
        lastPulse = now;
        // 辅助输入也可以发起拖放。没有实体按键时只预热一次，之后由接收面板自行超时。
        held = primaryPressed();
      } else {
        if (held) emit("end");
        held = false;
      }
    } else if (held) {
      if (!primaryPressed()) {
        held = false;
        emit("end");
      } else if (now - lastPulse >= 500) {
        lastPulse = now;
        emit("files");
      }
    }
  };
}

// 只查询专用拖放板的文件类型，不读取路径、内容或复制粘贴板。宿主意外退出后自动结束。
function observeDragBoard() {
  ObjC.import("AppKit");
  ObjC.bindFunction("getppid", ["int", []]);
  const parent = $.getppid();
  const board = $.NSPasteboard.pasteboardWithName($.NSPasteboardNameDrag);
  const fileTypes = $(["public.file-url"]);
  const output = $.NSFileHandle.fileHandleWithStandardOutput;
  const emit = event => output.writeData($(event + "\n").dataUsingEncoding($.NSUTF8StringEncoding));
  const containsFile = () => Boolean(ObjC.unwrap(board.availableTypeFromArray(fileTypes)));
  const primaryPressed = () => Boolean(Number($.NSEvent.pressedMouseButtons) & 1);
  const update = createDragSignal(Number(board.changeCount), emit);
  emit("ready");
  while (parent > 1 && $.getppid() === parent) {
    update(Number(board.changeCount), containsFile, primaryPressed, Date.now());
    $.NSThread.sleepForTimeInterval(0.04);
  }
}

if (typeof module !== "undefined") module.exports = { createDragSignal };
else observeDragBoard();
