export const readAvatar = (win: Window, file: File) =>
  new Promise<string>((resolve, reject) => {
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      reject(new Error("Выберите PNG, JPEG или WebP."));
      return;
    }
    if (file.size > 4 * 1024 * 1024) {
      reject(new Error("Изображение должно быть не больше 4 МБ."));
      return;
    }
    const FileReaderConstructor = (
      win as unknown as { FileReader: typeof FileReader }
    ).FileReader;
    const reader = new FileReaderConstructor();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () =>
      reject(new Error("Не удалось прочитать изображение."));
    reader.readAsDataURL(file);
  });
