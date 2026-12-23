-- Directory notes for the tmux popup. Resolve both path and origin at keypress.
local api = vim.api
local context = vim.fn.systemlist({
  "tmux", "display-message", "-p", "-t", assert(vim.env.NOTE_PANE),
  "#{pane_current_path}\n#{session_name}:#{window_index}.#{pane_index}  #{pane_title}",
})
assert(vim.v.shell_error == 0 and context[2], "Cannot find the source pane")
local cwd, origin = context[1], context[2]
local home = vim.env.XDG_DATA_HOME or (vim.env.HOME .. "/.local/share")
local dir = home .. "/tmux/notes"
local path = dir .. "/" .. vim.fn.sha256(cwd) .. ".json"

local function read()
  if not vim.uv.fs_stat(path) then return "" end
  return table.concat(vim.fn.readfile(path), "\n")
end

local saved = read()
local notes = saved == "" and {} or vim.json.decode(saved).notes

local records = {} -- Full notes keyed by their Neovim mark IDs.

local function store(updated, replacements)
  if read() ~= saved then error("Notes changed in another pane. Reopen to refresh.") end
  local data = vim.json.encode({ cwd = cwd, notes = updated })
  vim.fn.mkdir(dir, "p", tonumber("700", 8))
  local tmp = path .. "." .. vim.fn.getpid()
  assert(vim.fn.writefile({ data }, tmp) == 0, "Could not write notes")
  assert(vim.uv.fs_rename(tmp, path))
  notes, saved = updated, data
  for id, note in pairs(records) do
    records[id] = replacements[note] or note
  end
end

-- The popup starts with -u NONE, so load the usual mappings before local overrides.
vim.g.mapleader = " "
require("rontero.remap")

vim.o.termguicolors = true
vim.o.cmdheight = 0
vim.o.showmode = false
vim.o.laststatus = 2
vim.o.fillchars = "eob: "
vim.o.showtabline = 0
vim.o.linebreak = true
vim.o.breakindent = true
vim.o.shortmess = vim.o.shortmess .. "I"

-- Match _cc_fzf in .bashrc and keep Kitty's default background.
local function color(group, fg, bg, bold)
  api.nvim_set_hl(0, group, { fg = fg, bg = bg, bold = bold })
end
color("Normal", "#bfbdb6")
color("SignColumn")
color("WinBar", "#59c2ff", nil, true)
color("Stamp", "#8995a3")
color("StatusLine", "#bfbdb6")
color("Key", "#e6b450", nil, true)
color("CursorLine", "#e6e1cf", "#1f2733")
color("LineNr", "#5c6773")
color("CursorLineNr", "#ffb454", "#1f2733", true)
color("Visual", "#e6e1cf", "#34465b")
color("Search", "#ffb454", "#2d3640", true)
color("CurSearch", "#1f2733", "#ffb454", true)

local compact = vim.o.columns < 52
local function key(lhs, label)
  local padding = compact and " " or "  "
  return padding .. "%#Key#" .. lhs .. "%#StatusLine# " .. label
end

local list = api.nvim_get_current_buf()
local refs = api.nvim_create_namespace("notes")
local labels = api.nvim_create_namespace("origins")

local function title(note)
  for i, line in ipairs(note.lines) do
    if line:find("%S") then return line, i end
  end
  return "", 1
end

-- Track the whole line, including its newline. Neovim moves these ranges
-- with edits and restores them on undo, even when two titles are identical.
local function track(row, note)
  local id = api.nvim_buf_set_extmark(list, refs, row, 0, { end_row = row + 1, invalidate = true })
  records[id] = note
end

local function rows()
  local lines = api.nvim_buf_get_lines(list, 0, -1, false)
  local by_row, used = {}, {}
  for _, mark in ipairs(api.nvim_buf_get_extmarks(list, refs, 0, -1, { details = true })) do
    local id, row, range = mark[1], mark[2], mark[4]
    if not range.invalid and range.end_row > row then
      by_row[row + 1] = records[id]
      used[records[id]] = true
    end
  end
  -- A linewise cut and paste moves text without its mark.
  for i, line in ipairs(lines) do
    if not by_row[i] then
      for _, note in ipairs(records) do
        if not used[note] and title(note) == line then
          by_row[i], used[note] = note, true
          break
        end
      end
    end
  end
  return lines, by_row
end

local function decorate()
  local lines, by_row = rows()
  api.nvim_buf_clear_namespace(list, labels, 0, -1)
  for i, note in pairs(by_row) do
    local room = vim.o.columns - 8 - vim.fn.strdisplaywidth(lines[i])
    local label = note.pane
    if vim.fn.strdisplaywidth(label) > room then
      label = vim.fn.strcharpart(label, 0, math.max(0, room - 1)) .. "…"
    end
    if room > 5 then
      api.nvim_buf_set_extmark(list, labels, i - 1, 0, {
        virt_text = { { label .. "  ", "Stamp" } }, virt_text_pos = "right_align", hl_mode = "combine",
      })
    end
  end
end

local function entry(line, note)
  if not note then return { lines = { line }, pane = origin } end
  local text, first = title(note)
  if line == text then return note end
  local renamed = vim.deepcopy(note)
  renamed.lines[first] = line
  return renamed
end

-- Only a write of the list commits its removals, renames and ordering.
local function write_list()
  local lines, by_row = rows()
  local updated, replacements, added = {}, {}, {}
  for i, line in ipairs(lines) do
    if line:find("%S") then
      local old = by_row[i]
      local note = entry(line, old)
      table.insert(updated, note)
      if old then replacements[old] = note else added[i] = note end
    end
  end
  store(updated, replacements)
  for i, note in pairs(added) do track(i - 1, note) end
  vim.bo.modified = false
  decorate()
end

-- Write just this note against the last saved order. Other list edits
-- (including deleted rows) stay local to the list until its own :write.
local function write_note(row, previous, body)
  local updated = vim.list_extend({}, notes)
  local note = { lines = body, pane = previous and previous.pane or origin }
  local pos
  for i, item in ipairs(notes) do
    if item == previous then pos = i end
  end
  if pos then
    updated[pos] = note
  else
    table.insert(updated, math.min(row, #notes + 1), note)
  end
  store(updated, previous and { [previous] = note } or {})
  return note
end

local function edit(row, insert)
  local lines, by_row = rows()
  local previous = not insert and by_row[row]
  local draft = insert and { lines = { "" }, pane = origin } or entry(lines[row], previous)
  local dirty = vim.bo.modified
  vim.cmd.tabnew()
  local buf = api.nvim_get_current_buf()
  vim.bo.bufhidden = "wipe"
  vim.bo.buftype = "acwrite"
  api.nvim_buf_set_name(buf, "note://pane.md")
  api.nvim_buf_set_lines(buf, 0, -1, false, draft.lines)
  vim.bo.modified = false
  vim.wo.number = false
  vim.wo.cursorline = false
  vim.wo.wrap = true
  vim.wo.list = false
  vim.wo.signcolumn = "yes"
  vim.wo.winbar = "  " .. (insert and "New note" or "Edit note") .. "%=%#Stamp#"
    .. draft.pane:gsub("%%", "%%%%") .. "  "
  vim.wo.statusline = key(":w", "Save") .. key(":q!", "Discard")
    .. "%=%#Key#%{mode() == 'i' ? 'INSERT' : 'NORMAL'}  "

  api.nvim_create_autocmd("BufWriteCmd", { buffer = buf, callback = function()
    local body = api.nvim_buf_get_lines(buf, 0, -1, false)
    if table.concat(body):find("%S") then
      local note = write_note(row, previous, body)
      local text = title(note)
      if insert and not (#lines == 1 and lines[1] == "") then
        api.nvim_buf_set_lines(list, row - 1, row - 1, false, { text })
      elseif text ~= lines[row] then
        api.nvim_buf_set_text(list, row - 1, 0, row - 1, #lines[row], { text })
      end
      if not previous then track(row - 1, note) end
      vim.bo[list].modified = dirty
      api.nvim_create_autocmd("BufEnter", { buffer = list, once = true, callback = function()
        api.nvim_win_set_cursor(0, { row, 0 })
      end })
    end
    vim.bo.modified = false
    vim.schedule(function()
      if api.nvim_get_current_buf() == buf then vim.cmd.quit() end
    end)
  end })
  vim.keymap.set({ "n", "i" }, "<C-s>", "<Esc><Cmd>write<CR>", { buffer = buf })
  if insert then vim.cmd.startinsert() end
end

vim.bo.buftype = "acwrite"
api.nvim_buf_set_name(list, "notes://directory")
vim.wo.number = true
vim.wo.cursorline = true
vim.wo.wrap = false
vim.wo.list = true
vim.wo.listchars = "extends:…"
vim.wo.winbar = "  %<" .. vim.fn.fnamemodify(cwd, ":~"):gsub("%%", "%%%%") .. "%=%m  "
vim.wo.statusline = key("Enter", "Edit") .. key("o", "New") .. key(":wq", "Save")
  .. key(":q!", "Discard") .. (compact and "" or "%=%#Key#%{mode() == 'i' ? 'INSERT' : 'NORMAL'}  ")

local titles = {}
for i, note in ipairs(notes) do titles[i] = title(note) end
vim.bo.undolevels = -1
api.nvim_buf_set_lines(list, 0, -1, false, titles)
vim.cmd("setlocal undolevels<")
vim.bo.modified = false
for i, note in ipairs(notes) do track(i - 1, note) end
api.nvim_create_autocmd({ "TextChanged", "TextChangedI", "BufEnter" }, { buffer = list, callback = decorate })
api.nvim_create_autocmd("BufWriteCmd", { buffer = list, callback = write_list })
decorate()

local function row()
  return api.nvim_win_get_cursor(0)[1]
end

local function map(lhs, action)
  vim.keymap.set("n", lhs, action, { buffer = list })
end
map("<Esc>", "<Cmd>quit<CR>")
map("<CR>", function() edit(row(), false) end)
map("o", function()
  local empty = api.nvim_buf_line_count(list) == 1 and api.nvim_get_current_line() == ""
  edit(empty and 1 or row() + 1, true)
end)
map("O", function() edit(row(), true) end)
map("n", function() edit(1, true) end)
if #notes == 0 then edit(1, true) end
