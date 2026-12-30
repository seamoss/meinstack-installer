// Copy buttons beside commands.
for (const b of document.querySelectorAll("[data-copy]")) b.onclick = () =>
  navigator.clipboard.writeText(b.previousElementSibling.textContent).then(() => { b.textContent = "Copied"; setTimeout(() => { b.textContent = "Copy"; }, 2000); }, () => { b.textContent = "Select it"; });
